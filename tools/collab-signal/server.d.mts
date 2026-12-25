export declare const SIGNAL_LIMITS: Readonly<{
  messageBytes: number;
  roomSize: number;
  connections: number;
  messageBurst: number;
  messagesPerSecond: number;
  byteBurst: number;
  bytesPerSecond: number;
  bufferedBytes: number;
}>;

export interface SignalServerOptions {
  /** 0 picks a free one. Default 8787. */
  port?: number;
  /** Default 127.0.0.1: the TLS proxy is on the same machine. */
  host?: string;
  /** `Origin` headers that may connect. Null: pages on this machine only. */
  origins?: readonly string[] | null;
  /** Tests only: sees every message in and out. */
  onFrame?: ((direction: 'in' | 'out', frame: string) => void) | null;
}

export interface SignalServer {
  port: number;
  stats(): { rooms: number; sockets: number };
  close(): Promise<void>;
}

export declare function startSignalServer(options?: SignalServerOptions): Promise<SignalServer>;
