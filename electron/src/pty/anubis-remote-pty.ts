/**
 * AnubisRemotePty — a node-pty IPty-shaped mock whose backend is a TCP
 * connection to the Anubis PTY bridge on the Linux VM (172.30.0.20:9876).
 *
 * From the caller's point of view this is indistinguishable from a local
 * node-pty instance: same .onData / .onExit / .write / .resize / .kill /
 * .pid shape. The xterm.js widget renders our bytes identically to how it
 * rendered local-shell bytes.
 *
 * Protocol per spec §4.6 — pty.bytes (server→client), pty.input /
 * pty.resize (client→server), pty.exit (server→client on CC exit).
 */
import net from "node:net";
import { EventEmitter } from "node:events";

import {
  Frame,
  NdjsonParser,
  encodeFrame,
  makeFrame,
} from "./frames";

export interface AnubisRemotePtyOptions {
  host: string;
  port: number;
  spaceId: string;
  cols: number;
  rows: number;
  // NOTE: no `cwd` field. The bridge runs on Linux and decides the cwd for
  // CC (via `--cc-cwd` or `/home/user` default). Clients on Windows would
  // otherwise forward native paths like `C:\Users\...` which the bridge
  // cannot honor. Keeping cwd out of the hello payload is Phase 4.0
  // punch-list item #2: "Windows cwd from hello payload falls back
  // silently to bridge's own cwd" — resolved by simply not sending one.
  // Phase 4.2 may reintroduce a logical workspace identifier if a
  // bridge-side workspace map is added.
  sessionIdHint?: string;
}

type DataListener = (data: string) => void;
type ExitListener = (exitEvent: { exitCode: number; signal?: number }) => void;

/**
 * Implements a subset of node-pty's IPty interface. The members we don't
 * use from node-pty (process name, handleFlowControl, etc.) are present as
 * no-ops / stubs so the TypeScript contract stays compatible for the one
 * consumer site in terminal.ts.
 */
export class AnubisRemotePty {
  public readonly pid: number = -1; // sentinel — not a real local process
  public readonly cols: number;
  public readonly rows: number;
  public readonly process: string = "anubis-remote-pty";

  private socket: net.Socket;
  private parser = new NdjsonParser();
  private emitter = new EventEmitter();
  private seq = 1;
  private connected = false;
  private closed = false;

  constructor(private readonly options: AnubisRemotePtyOptions) {
    this.cols = options.cols;
    this.rows = options.rows;

    this.socket = net.createConnection(options.port, options.host);
    this.socket.setNoDelay(true);
    this.socket.on("connect", () => this.handleConnect());
    this.socket.on("data", (chunk) => this.handleRawData(chunk));
    this.socket.on("close", () => this.handleClose(0));
    this.socket.on("error", (err) => this.handleError(err));
  }

  // --- node-pty IPty-shaped API ---

  public onData(listener: DataListener): { dispose(): void } {
    this.emitter.on("data", listener);
    return { dispose: () => this.emitter.off("data", listener) };
  }

  public onExit(listener: ExitListener): { dispose(): void } {
    this.emitter.on("exit", listener);
    return { dispose: () => this.emitter.off("exit", listener) };
  }

  public write(data: string): void {
    if (!this.connected || this.closed) return;
    const frame = makeFrame("pty.input", this.nextSeq(), {
      data: Buffer.from(data, "utf-8").toString("base64"),
    });
    this.socket.write(encodeFrame(frame));
  }

  public resize(cols: number, rows: number): void {
    if (!this.connected || this.closed) return;
    const frame = makeFrame("pty.resize", this.nextSeq(), { cols, rows });
    this.socket.write(encodeFrame(frame));
  }

  public kill(signal?: string): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.socket.end();
    } catch {
      /* noop */
    }
    this.emitter.emit("exit", { exitCode: 0, signal: signal ? 15 : undefined });
  }

  public clear(): void {
    // No-op — scrollback lives on the remote bridge side (unbounded per spec §12.3)
  }

  public pause(): void {
    this.socket.pause();
  }

  public resume(): void {
    this.socket.resume();
  }

  // --- internals ---

  private nextSeq(): number {
    return this.seq++;
  }

  private handleConnect(): void {
    this.connected = true;
    // Hello payload deliberately does NOT include `cwd`. The Linux PTY
    // bridge chooses the working directory for CC (`--cc-cwd` override
    // or `/home/user` default). Forwarding `process.cwd()` from a
    // Windows client would send a path the bridge cannot honor.
    const hello = makeFrame("hello", this.nextSeq(), {
      space_id: this.options.spaceId,
      client_version: "anubis-shell-v4",
      rows: this.rows,
      cols: this.cols,
      session_id_hint: this.options.sessionIdHint,
    });
    this.socket.write(encodeFrame(hello));
  }

  private handleRawData(chunk: Buffer | string): void {
    const frames = this.parser.push(chunk);
    for (const frame of frames) {
      this.handleFrame(frame);
    }
  }

  private handleFrame(frame: Frame): void {
    switch (frame.ch) {
      case "hello_ack":
        // Server acknowledged, nothing to do
        break;
      case "pty.bytes": {
        const b64 = (frame.payload as { data: string }).data;
        const decoded = Buffer.from(b64, "base64").toString("utf-8");
        this.emitter.emit("data", decoded);
        break;
      }
      case "pty.exit": {
        const { code } = frame.payload as { code?: number };
        this.handleClose(code ?? 0);
        break;
      }
      case "events.alert":
      case "brain.status":
      case "brain.interject":
      case "brain.whisper":
        // Side-channel events — forwarded to EventEmitter for consumers that care.
        // In Phase 4.0b only pty.bytes matters for the terminal pane; the side
        // panel wiring (Phase 4.1) will subscribe to these via a separate route.
        this.emitter.emit("anubis:" + frame.ch, frame.payload);
        break;
      default:
        // Unknown channel — log for protocol debugging, do not crash
        // eslint-disable-next-line no-console
        console.warn("[AnubisRemotePty] unknown frame channel:", frame.ch);
    }
  }

  private handleClose(code: number): void {
    if (this.closed) return;
    this.closed = true;
    this.emitter.emit("exit", { exitCode: code });
  }

  private handleError(err: Error): void {
    // eslint-disable-next-line no-console
    console.error("[AnubisRemotePty] socket error:", err);
    if (!this.closed) {
      this.handleClose(1);
    }
  }
}
