const { describe, test, before, after } = require("node:test");
const assert = require("node:assert");
const { execFileSync } = require("node:child_process");
const fs = require("fs");
const path = require("path");
const net = require("net");
const tls = require("tls");
const { SMTPMonitorType } = require("../../../server/monitor-types/smtp");
const { UP, PENDING } = require("../../../src/util");
const { scratchDir } = require("../helpers");

/** How long the test certificate lasts, so the days remaining are known. */
const CERT_DAYS = 42;

/**
 * A self-signed certificate for localhost, generated for this run rather than
 * committed, so that nothing in the repository expires.
 * @returns {{key: string, cert: string}} PEM private key and certificate
 */
function selfSigned() {
    const dir = fs.mkdtempSync(scratchDir(`kuma-smtp-cert-${process.pid}-`));
    const keyPath = path.join(dir, "key.pem");
    const certPath = path.join(dir, "cert.pem");

    try {
        execFileSync(
            "openssl",
            [
                "req",
                "-x509",
                "-newkey",
                "rsa:2048",
                "-nodes",
                "-keyout",
                keyPath,
                "-out",
                certPath,
                "-days",
                String(CERT_DAYS),
                "-subj",
                "/CN=localhost",
                "-addext",
                "subjectAltName=DNS:localhost",
            ],
            { stdio: ["ignore", "ignore", "ignore"] }
        );

        return {
            key: fs.readFileSync(keyPath, "utf8"),
            cert: fs.readFileSync(certPath, "utf8"),
        };
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

describe("SMTP Monitor", () => {
    let credentials;

    before(() => {
        credentials = selfSigned();
    });

    /**
     * Answer the handful of commands nodemailer's verify() sends. No greeting is
     * written here: a session gets one when it opens, and none after STARTTLS.
     * @param {net.Socket} socket Connected socket, plain or already secure
     * @param {object} behaviour advertiseStartTls announces it in the EHLO reply, onStartTls upgrades the connection
     * @returns {void}
     */
    function answerCommands(socket, behaviour = {}) {
        socket.on("error", () => {
            // The certificate probe hangs up as soon as it has the certificate,
            // which arrives here as a reset rather than a clean close.
        });

        socket.on("data", (chunk) => {
            const command = chunk.toString("utf8").trim().toUpperCase();

            if (command.startsWith("EHLO")) {
                socket.write(behaviour.advertiseStartTls ? "250-test\r\n250 STARTTLS\r\n" : "250-test\r\n250 OK\r\n");
                return;
            }

            if (command.startsWith("STARTTLS") && behaviour.onStartTls) {
                socket.write("220 go ahead\r\n");
                behaviour.onStartTls(socket);
                return;
            }

            if (command.startsWith("QUIT")) {
                socket.write("221 bye\r\n");
                socket.end();
                return;
            }

            socket.write("250 OK\r\n");
        });
    }

    /**
     * Start a server and return the port it listens on.
     * @param {net.Server} server Server to listen with
     * @returns {Promise<number>} The port
     */
    function listen(server) {
        return new Promise((resolve, reject) => {
            server.once("error", reject);
            server.listen(0, "127.0.0.1", () => {
                resolve(server.address().port);
            });
        });
    }

    /**
     * A server that is TLS from the first byte.
     * @returns {tls.Server} The server, not yet listening
     */
    function smtpsServer() {
        const server = tls.createServer({ key: credentials.key, cert: credentials.cert }, (socket) => {
            socket.write("220 test ESMTP\r\n");
            answerCommands(socket);
        });
        server.on("tlsClientError", () => {});
        return server;
    }

    /**
     * A plain server that offers STARTTLS and upgrades on request.
     * @returns {net.Server} The server, not yet listening
     */
    function startTlsServer() {
        const server = net.createServer((socket) => {
            socket.write("220 test ESMTP\r\n");
            answerCommands(socket, {
                advertiseStartTls: true,
                onStartTls: (plain) => {
                    plain.removeAllListeners("data");
                    const secure = new tls.TLSSocket(plain, {
                        isServer: true,
                        key: credentials.key,
                        cert: credentials.cert,
                    });
                    answerCommands(secure);
                },
            });
        });
        return server;
    }

    /**
     * A monitor that records what the type hands to handleTlsInfo.
     * @param {number} port Port the test server listens on
     * @param {string} smtpSecurity One of secure, starttls or nostarttls
     * @returns {{monitor: object, stored: object[]}} The monitor and what it was given
     */
    function monitorStub(port, smtpSecurity) {
        const stored = [];

        return {
            monitor: {
                name: "smtp test",
                hostname: "localhost",
                port: port,
                smtpSecurity: smtpSecurity,
                timeout: 5,
                isEnabledExpiryNotification: () => false,
                handleTlsInfo: async (tlsInfo) => {
                    stored.push(tlsInfo);
                },
            },
            stored: stored,
        };
    }

    /**
     * Assert that a stored tlsInfo describes the test certificate.
     * @param {object} tlsInfo What the monitor was given
     * @returns {void}
     */
    function assertTestCertificate(tlsInfo) {
        assert.strictEqual(tlsInfo.certInfo.subject.CN, "localhost");
        assert.ok(
            tlsInfo.certInfo.daysRemaining === CERT_DAYS || tlsInfo.certInfo.daysRemaining === CERT_DAYS - 1,
            `daysRemaining was ${tlsInfo.certInfo.daysRemaining}, expected about ${CERT_DAYS}`
        );
        assert.strictEqual(tlsInfo.hostnameMatchMonitorUrl, true);
        // Self-signed, so the certificate is read but does not verify.
        assert.strictEqual(tlsInfo.valid, false);
    }

    describe("SMTPS", () => {
        let server;
        let port;

        before(async () => {
            server = smtpsServer();
            port = await listen(server);
        });

        after(() => server.close());

        test("the certificate reaches the monitor", async () => {
            const { monitor, stored } = monitorStub(port, "secure");
            const heartbeat = {
                msg: "",
                status: PENDING,
            };

            // An untrusted certificate fails the connection check, which is the
            // case this exists for: the certificate is still stored.
            await assert.rejects(() => new SMTPMonitorType().check(monitor, heartbeat, {}));

            assert.strictEqual(stored.length, 1);
            assertTestCertificate(stored[0]);
        });
    });

    describe("STARTTLS", () => {
        let server;
        let port;

        before(async () => {
            server = startTlsServer();
            port = await listen(server);
        });

        after(() => server.close());

        test("the certificate reaches the monitor", async () => {
            const { monitor, stored } = monitorStub(port, "starttls");
            const heartbeat = {
                msg: "",
                status: PENDING,
            };

            await assert.rejects(() => new SMTPMonitorType().check(monitor, heartbeat, {}));

            assert.strictEqual(stored.length, 1);
            assertTestCertificate(stored[0]);
        });

        test("ignoring STARTTLS reads no certificate", async () => {
            const { monitor, stored } = monitorStub(port, "nostarttls");
            const heartbeat = {
                msg: "",
                status: PENDING,
            };

            await new SMTPMonitorType().check(monitor, heartbeat, {});

            assert.strictEqual(heartbeat.status, UP);
            assert.strictEqual(stored.length, 0);
        });
    });
});
