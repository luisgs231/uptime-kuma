const { MonitorType } = require("./monitor-type");
const { UP, log } = require("../../src/util");
const { checkCertificate, checkCertificateHostname } = require("../util-server");
const nodemailer = require("nodemailer");
const net = require("net");
const os = require("os");
const tls = require("tls");

/** Seconds to allow for the certificate handshake when the monitor carries no timeout. */
const DEFAULT_TIMEOUT = 10;

class SMTPMonitorType extends MonitorType {
    name = "smtp";

    /**
     * @inheritdoc
     */
    async check(monitor, heartbeat, _server) {
        let options = {
            port: monitor.port || 25,
            host: monitor.hostname,
            secure: monitor.smtpSecurity === "secure", // use SMTPS (not STARTTLS)
            ignoreTLS: monitor.smtpSecurity === "nostarttls", // don't use STARTTLS even if it's available
            requireTLS: monitor.smtpSecurity === "starttls", // use STARTTLS or fail
        };

        // Before verify(), not after: an expired certificate makes verify() throw,
        // and the expiry notice is the one thing worth having in that case. The
        // handshake below accepts an invalid certificate on purpose, so that the
        // days remaining and the validity flag reach the dashboard either way.
        if (options.secure || options.requireTLS) {
            await this.readCertificate(monitor, options);
        }

        let transporter = nodemailer.createTransport(options);
        try {
            await transporter.verify();

            heartbeat.status = UP;
            heartbeat.msg = "SMTP connection verifies successfully";
        } catch (e) {
            throw new Error(`SMTP connection doesn't verify: ${e}`);
        } finally {
            transporter.close();
        }
    }

    /**
     * Read the server certificate and hand it to the monitor, in the shape the
     * HTTP monitors store.
     * @param {object} monitor The monitor being checked
     * @param {object} options Transport options, carrying the host, port and security mode
     * @returns {Promise<void>}
     */
    async readCertificate(monitor, options) {
        const timeout = (monitor.timeout > 0 ? monitor.timeout : DEFAULT_TIMEOUT) * 1000;

        let socket;
        try {
            socket = options.secure
                ? await connectSMTPS(options.host, options.port, timeout)
                : await connectSTARTTLS(options.host, options.port, timeout);
        } catch (e) {
            // A handshake that cannot be made is not reported as a failure here:
            // verify() runs next, and it is what decides up or down.
            log.debug("monitor", `[${monitor.name}] no certificate read: ${e.message}`);
            return;
        }

        try {
            const tlsInfo = checkCertificate(socket);
            tlsInfo.valid = socket.authorized || false;
            tlsInfo.hostnameMatchMonitorUrl = checkCertificateHostname(tlsInfo.certInfo.raw, options.host);

            await monitor.handleTlsInfo(tlsInfo);
        } finally {
            socket.destroy();
        }
    }
}

/**
 * Open an SMTPS connection, which is TLS from the first byte.
 * @param {string} hostname Host to connect to
 * @param {number} port Port to connect to
 * @param {number} timeout Milliseconds to allow for the handshake
 * @returns {Promise<tls.TLSSocket>} The connected socket
 */
function connectSMTPS(hostname, port, timeout) {
    return new Promise((resolve, reject) => {
        const socket = tls.connect({
            host: hostname,
            port: port,
            servername: hostname,
            rejectUnauthorized: false,
        });

        const timer = setTimeout(() => {
            socket.destroy();
            reject(new Error(`the TLS handshake timed out after ${timeout}ms`));
        }, timeout);

        socket.once("error", (e) => {
            clearTimeout(timer);
            socket.destroy();
            reject(e);
        });

        socket.once("secureConnect", () => {
            clearTimeout(timer);
            resolve(socket);
        });
    });
}

/**
 * Walk the SMTP greeting, EHLO and STARTTLS, then upgrade the connection.
 * @param {string} hostname Host to connect to
 * @param {number} port Port to connect to
 * @param {number} timeout Milliseconds to allow for the whole exchange
 * @returns {Promise<tls.TLSSocket>} The upgraded socket
 */
function connectSTARTTLS(hostname, port, timeout) {
    return new Promise((resolve, reject) => {
        const socket = net.connect({
            host: hostname,
            port: port,
        });

        let buffer = "";
        let stage = "greeting";
        let settled = false;

        const timer = setTimeout(() => {
            fail(new Error(`the STARTTLS exchange timed out after ${timeout}ms`));
        }, timeout);

        /**
         * End the attempt, once, taking the connection down with it.
         * @param {Error} e Why the exchange did not finish
         * @returns {void}
         */
        const fail = (e) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            socket.destroy();
            reject(e);
        };

        socket.once("error", fail);
        socket.once("close", () => {
            fail(new Error("the server closed the connection before STARTTLS"));
        });

        socket.on("data", (chunk) => {
            buffer += chunk.toString("utf8");

            const code = replyCode(buffer);
            if (code === null) {
                return;
            }
            buffer = "";

            if (stage === "greeting") {
                if (code !== 220) {
                    fail(new Error(`the greeting was ${code}, not 220`));
                    return;
                }
                stage = "ehlo";
                socket.write(`EHLO ${os.hostname()}\r\n`);
                return;
            }

            if (stage === "ehlo") {
                if (code !== 250) {
                    fail(new Error(`EHLO was answered ${code}, not 250`));
                    return;
                }
                stage = "starttls";
                socket.write("STARTTLS\r\n");
                return;
            }

            if (code !== 220) {
                fail(new Error(`STARTTLS was answered ${code}, not 220`));
                return;
            }

            // The raw socket must not be read from once it is wrapped, so this
            // listener goes before the TLS socket takes it over.
            socket.removeAllListeners("data");
            socket.removeAllListeners("close");

            const secureSocket = tls.connect({
                socket: socket,
                servername: hostname,
                rejectUnauthorized: false,
            });

            secureSocket.once("error", fail);
            secureSocket.once("secureConnect", () => {
                settled = true;
                clearTimeout(timer);
                resolve(secureSocket);
            });
        });
    });
}

/**
 * The status code of a complete SMTP reply, or null while one is still arriving.
 * A reply can run over several lines, and only its last line separates the code
 * with a space rather than a hyphen.
 * @param {string} buffer Everything read since the last reply
 * @returns {number | null} The status code, or null if the reply is incomplete
 */
function replyCode(buffer) {
    if (!buffer.endsWith("\r\n")) {
        return null;
    }

    const lines = buffer.split("\r\n").filter((line) => line !== "");
    const last = lines[lines.length - 1];

    if (!last || !/^\d{3} /.test(last)) {
        return null;
    }

    return Number(last.slice(0, 3));
}

module.exports = {
    SMTPMonitorType,
};
