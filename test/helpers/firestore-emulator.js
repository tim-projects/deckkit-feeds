const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");

function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.unref();
        server.on("error", reject);
        server.listen(0, "127.0.0.1", () => {
            const { port } = server.address();
            server.close(() => resolve(port));
        });
    });
}

function firestoreEmulatorCommand(port, configPath) {
    const cacheDirectory = path.join(
        os.homedir(),
        ".cache",
        "firebase",
        "emulators",
    );
    const jars = fs
        .readdirSync(cacheDirectory)
        .filter((file) => file.startsWith("cloud-firestore-emulator-"))
        .sort()
        .reverse();
    if (jars.length === 0) {
        return {
            command: "firebase",
            args: [
                "emulators:start",
                "--only",
                "firestore",
                "--project",
                "demo-deckkit",
                "--config",
                configPath,
            ],
        };
    }
    return {
        command: "java",
        args: [
            "-jar",
            path.join(cacheDirectory, jars[0]),
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
            "--project_id",
            "demo-deckkit",
        ],
    };
}

async function startFirestoreEmulator() {
    const port = await freePort();
    const directory = fs.mkdtempSync(
        path.join(os.tmpdir(), "deckkit-firestore-emulator-"),
    );
    const configPath = path.join(directory, "firebase.json");
    fs.writeFileSync(
        configPath,
        JSON.stringify({
            emulators: {
                firestore: { host: "127.0.0.1", port },
                ui: { enabled: false },
            },
        }),
    );

    const command = firestoreEmulatorCommand(port, configPath);
    const child = spawn(command.command, command.args, {
        detached: true,
        stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    let exited = false;
    const ready = new Promise((resolve, reject) => {
        const timeout = setTimeout(
            () =>
                reject(
                    new Error(`Firestore emulator did not start:\n${output}`),
                ),
            180000,
        );
        const onData = (chunk) => {
            output += chunk.toString();
        };
        child.stdout.on("data", onData);
        child.stderr.on("data", onData);
        child.on("exit", (code) => {
            exited = true;
            clearTimeout(timeout);
            reject(
                new Error(`Firestore emulator exited with ${code}:\n${output}`),
            );
        });

        const checkPort = () => {
            const socket = net.createConnection({ host: "127.0.0.1", port });
            socket.once("connect", () => {
                socket.destroy();
                clearTimeout(timeout);
                resolve();
            });
            socket.once("error", () => {
                socket.destroy();
                setTimeout(checkPort, 100);
            });
        };
        checkPort();
    });

    await ready;
    process.env.FIRESTORE_EMULATOR_HOST = `127.0.0.1:${port}`;
    process.env.GCLOUD_PROJECT = "demo-deckkit";

    return {
        async stop() {
            try {
                process.kill(-child.pid, "SIGTERM");
            } catch {
                // The emulator process group already exited.
            }
            if (!exited) {
                if (!exited) {
                    await new Promise((resolve) => child.once("exit", resolve));
                }
            }
            fs.rmSync(directory, { recursive: true, force: true });
            delete process.env.FIRESTORE_EMULATOR_HOST;
            delete process.env.GCLOUD_PROJECT;
        },
    };
}

module.exports = { startFirestoreEmulator };
