import type { ClientMessage, Participant, ServerEvent } from "../shared/events";

export type SocketData = {
  clientId: string | null;
  nickname: string | null;
  path: string | null;
  /** Decided on the upgrade request (docs/adr/0009-owner-by-connection.md). */
  owner: boolean;
};

type Socket = Bun.ServerWebSocket<SocketData>;

const TOPIC = "review";
const OWNER_TOPIC = "owner";
const MAX_FIELD = 4096;

/** Tracks connected browsers and broadcasts events to all of them. */
export class Hub {
  private readonly sockets = new Set<Socket>();
  private server: Bun.Server<SocketData> | null = null;

  /**
   * @param isHidden paths never shown in presence (ignored files, which only
   *   the owner can open).
   */
  constructor(
    private readonly isHidden: (path: string) => boolean = () => false,
  ) {}

  attach(server: Bun.Server<SocketData>): void {
    this.server = server;
  }

  publish(event: ServerEvent): void {
    // Server.publish reaches every subscriber, including the sender.
    this.server?.publish(TOPIC, JSON.stringify(event), false);
  }

  /** Sends to the owner's browsers only. */
  publishToOwner(event: ServerEvent): void {
    this.server?.publish(OWNER_TOPIC, JSON.stringify(event), false);
  }

  readonly handlers = {
    data: {} as SocketData,
    open: (ws: Socket) => {
      this.sockets.add(ws);
      ws.subscribe(TOPIC);
      if (ws.data.owner) ws.subscribe(OWNER_TOPIC);
    },
    message: (ws: Socket, raw: string | Buffer) => {
      const message = parse(String(raw));
      if (message?.type === "hello") {
        ws.data.clientId = message.clientId;
        ws.data.nickname = message.nickname;
      } else if (message?.type === "view") {
        ws.data.path = message.path;
      } else {
        return;
      }
      this.publishPresence();
    },
    close: (ws: Socket) => {
      this.sockets.delete(ws);
      this.publishPresence();
    },
  };

  participants(): Participant[] {
    const result: Participant[] = [];
    for (const { data } of this.sockets) {
      if (data.clientId && data.nickname) {
        result.push({
          clientId: data.clientId,
          nickname: data.nickname,
          path: data.path && this.isHidden(data.path) ? null : data.path,
        });
      }
    }
    return result;
  }

  /** Whether any browser has the file open. */
  isViewing(path: string): boolean {
    for (const { data } of this.sockets) if (data.path === path) return true;
    return false;
  }

  private publishPresence(): void {
    this.publish({
      type: "presence.changed",
      participants: this.participants(),
    });
  }
}

const isText = (value: unknown, max = MAX_FIELD): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= max;

function parse(raw: string): ClientMessage | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const message = parsed as Record<string, unknown>;
  if (
    message.type === "hello" &&
    isText(message.nickname, 50) &&
    isText(message.clientId, 100)
  ) {
    return {
      type: "hello",
      nickname: message.nickname,
      clientId: message.clientId,
    };
  }
  if (
    message.type === "view" &&
    (message.path === null || isText(message.path))
  ) {
    return { type: "view", path: message.path };
  }
  return null;
}
