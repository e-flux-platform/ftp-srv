const { expect } = require("chai");
const { spawn } = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");

const BIN = path.resolve(__dirname, "../bin/index.js");
const HOST = "127.0.0.1";
const PORT = 8930;
const PASV_MIN = 8940;
const PASV_MAX = 8949;

describe("Command line", function () {
  this.timeout(10000);

  let child;
  let errors;
  let root;

  function start(...args) {
    errors = "";
    child = spawn(process.execPath, [BIN, `ftp://${HOST}:${PORT}`, ...args], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
  }

  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), "ftp-srv-bin-")),
    );
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
    if (!child || child.exitCode !== null) return undefined;
    return new Promise((resolve) => {
      const kill = setTimeout(() => child.kill("SIGKILL"), 2000);
      child.once("exit", () => {
        clearTimeout(kill);
        resolve();
      });
      child.kill("SIGTERM");
    });
  });

  // The process needs a moment before it listens, so this tries until it gets a connection.
  function open(deadline = Date.now() + 5000) {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection(PORT, HOST);
      socket.once("connect", () => resolve(socket));
      socket.once("error", (err) => {
        if (child.exitCode !== null)
          return reject(new Error(`The process stopped: ${errors}`));
        if (Date.now() > deadline) return reject(err);
        return setTimeout(() => open(deadline).then(resolve, reject), 50);
      });
    });
  }

  // Sends the commands one by one and gives the reply to each, after the greeting.
  async function talk(...commands) {
    const socket = await open();
    let text = "";
    let read = 0;
    socket.setEncoding("utf8");
    socket.on("data", (chunk) => {
      text += chunk;
    });
    socket.on("error", () => {});
    const reply = () =>
      new Promise((resolve, reject) => {
        const started = Date.now();
        const check = () => {
          const line = /^\d{3} .*\r\n/m.exec(text.slice(read));
          if (line) {
            read += line.index + line[0].length;
            return resolve(line[0].trim());
          }
          if (Date.now() - started > 3000)
            return reject(new Error(`No reply in "${text.slice(read)}"`));
          return setTimeout(check, 5);
        };
        check();
      });

    try {
      const replies = [await reply()];
      for (const command of commands) {
        socket.write(`${command}\r\n`);
        replies.push(await reply());
      }
      return replies;
    } finally {
      socket.destroy();
    }
  }

  it("serves the account of --username and --password under --root", async () => {
    start("--username", "meg", "--password", "secret", "--root", root);

    const replies = await talk("USER meg", "PASS secret", "MKD made");

    expect(replies.map((reply) => reply.slice(0, 3))).to.eql([
      "220",
      "331",
      "230",
      "257",
    ]);
    expect(fs.statSync(path.join(root, "made")).isDirectory()).to.equal(true);
  });

  it("refuses another password", async () => {
    start("--username", "meg", "--password", "secret", "--root", root);

    const replies = await talk("USER meg", "PASS guess");

    expect(replies[2]).to.match(/^530 /);
  });

  it("takes anonymous without a password when there is no --username", async () => {
    start("--root", root);

    const replies = await talk("USER anonymous", "MKD made");

    expect(replies.map((reply) => reply.slice(0, 3))).to.eql([
      "220",
      "230",
      "257",
    ]);
  });

  it("reads the accounts and their roots from --credentials", async () => {
    const own = path.join(root, "own");
    fs.mkdirSync(own);
    const credentials = path.join(root, "credentials.json");
    fs.writeFileSync(
      credentials,
      JSON.stringify([
        { username: "meg", password: "secret", root: own },
        { username: "jo", password: "other" },
      ]),
    );
    start("--credentials", credentials, "--username", "unused", "--root", root);

    const replies = await talk("USER meg", "PASS secret", "MKD made");

    expect(replies.map((reply) => reply.slice(0, 3))).to.eql([
      "220",
      "331",
      "230",
      "257",
    ]);
    expect(fs.statSync(path.join(own, "made")).isDirectory()).to.equal(true);
  });

  it("refuses the commands that write with --read-only", async () => {
    start(
      "--username",
      "meg",
      "--password",
      "secret",
      "--root",
      root,
      "--read-only",
    );

    const replies = await talk("USER meg", "PASS secret", "MKD made");

    expect(replies[3]).to.match(/^502 /);
    expect(fs.existsSync(path.join(root, "made"))).to.equal(false);
  });

  it("opens passive connections on --pasv-url, between --pasv-min and --pasv-max", async () => {
    start(
      "--root",
      root,
      "--pasv-url",
      HOST,
      "--pasv-min",
      String(PASV_MIN),
      "--pasv-max",
      String(PASV_MAX),
    );

    const replies = await talk("USER anonymous", "PASV");

    const [, address, high, low] =
      /^227 .*\((\d+,\d+,\d+,\d+),(\d+),(\d+)\)/.exec(replies[2]);
    expect(address).to.equal(HOST.replace(/\./g, ","));
    expect(Number(high) * 256 + Number(low)).to.be.within(PASV_MIN, PASV_MAX);
  });
});
