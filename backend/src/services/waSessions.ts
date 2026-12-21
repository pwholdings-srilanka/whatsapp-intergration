import makeWASocket, {
  Browsers,
  DisconnectReason,
  fetchLatestBaileysVersion,
  makeCacheableSignalKeyStore,
  type AnyMessageContent,
  type AuthenticationState,
  type ConnectionState,
  type WAMessage,
  type WAMessageUpdate,
  type WAVersion,
} from "baileys";
import { pino, type Logger } from "pino";
import QRCode from "qrcode";
import type { Env } from "../config/env.js";
import type { Db } from "../db/db.js";
import { HttpError } from "../lib/errors.js";
import { maskPhone } from "../lib/phone.js";
import { markWaConnected, updateWa } from "../repos/companySettings.js";
import { clearWaSession, companiesWithWaSession, dbAuthState, hasWaSession } from "../repos/waAuth.js";

/**
 * One WhatsApp linked device per company, kept open in this API process.
 *
 * The company scans a QR code with WhatsApp on its phone (Settings → Linked devices);
 * the session keys are stored encrypted in wa_auth_keys, so the link survives restarts.
 * Run ONE API instance: two processes holding the same session replace each other.
 */

/**
 * - not_linked: no session (never linked, or logged out) → show "Connect"
 * - starting:   preparing a QR code, or opening a stored session
 * - qr:         waiting for the phone to scan
 * - connected:  linked and online
 * - reconnecting: linked; the connection dropped and is being retried
 * - offline:    linked, but not connected and not retrying → show "Reconnect"
 */
export type WaState = "not_linked" | "starting" | "qr" | "connected" | "reconnecting" | "offline";

export interface WaLive {
  state: WaState;
  /** PNG data URL of the current QR code (state "qr" only). */
  qr: string | null;
  /** The last QR code expired before it was scanned. */
  qrExpired: boolean;
}

/** The parts of a WhatsApp socket the portal uses (a fake one is injected in tests). */
export interface WaSocket {
  ev: {
    on(event: "connection.update", fn: (u: Partial<ConnectionState>) => void): void;
    on(event: "creds.update", fn: () => void): void;
    on(event: "messages.update", fn: (u: WAMessageUpdate[]) => void): void;
    on(event: "messages.upsert", fn: (u: { messages: WAMessage[]; type: string }) => void): void;
  };
  user?: { id: string; name?: string; verifiedName?: string } | undefined;
  sendMessage(jid: string, content: AnyMessageContent): Promise<WAMessage | undefined>;
  onWhatsApp(...phones: string[]): Promise<{ jid: string; exists: boolean }[] | undefined>;
  logout(msg?: string): Promise<void>;
  end(error: Error | undefined): void | Promise<void>;
}

/** A receipt for a message this portal sent: WhatsApp's status number (2 sent, 3 delivered, 4 read, 5 played, 0 error). */
export type WaStatusListener = (companyId: string, messageId: string, status: number) => void;

/** A text message someone sent to the company's number: their number (E.164) and the text. */
export type WaIncomingListener = (companyId: string, from: string, text: string) => void;

/**
 * The sender's phone number of an incoming message. With WhatsApp's private ids (@lid) the
 * number is in the key's alternate jid, when WhatsApp gives it.
 */
export function incomingPhone(key: WAMessage["key"] | null | undefined): string | null {
  const k = (key ?? {}) as Record<string, unknown>;
  for (const jid of [k.remoteJid, k.remoteJidAlt, k.senderPn]) {
    if (typeof jid === "string" && jid.endsWith("@s.whatsapp.net")) return phoneFromJid(jid);
  }
  return null;
}

/** The plain text of a message (typed text only: no captions, buttons or media). */
export function incomingText(m: WAMessage): string | null {
  const t = m.message?.conversation ?? m.message?.extendedTextMessage?.text;
  return typeof t === "string" ? t : null;
}

export type WaSocketFactory = (opts: { auth: AuthenticationState; logger: Logger; version?: WAVersion }) => WaSocket;

interface Session {
  sock: WaSocket | null;
  state: WaState;
  qr: string | null;
  qrExpired: boolean;
  attempt: number;
  timer: NodeJS.Timeout | null;
  /** Stops a stale socket's late events from touching a newer one. */
  generation: number;
  /** Set while the company is logging out, so the close event isn't treated as an error. */
  closing: boolean;
}

/** Reconnect delays after an unexpected drop: 2s, 4s … capped at 60s, then give up (offline). */
const MAX_RECONNECTS = 8;
const backoffMs = (attempt: number) => Math.min(60_000, 2000 * 2 ** Math.max(0, attempt - 1));

const MESSAGES = {
  loggedOut: "WhatsApp was logged out from the phone (Linked devices). Scan the QR code again to reconnect.",
  replaced: "This link was taken over by another connection. Select Reconnect to use it here again.",
  forbidden: "WhatsApp refused the connection. The number may be restricted by WhatsApp. Check WhatsApp on your phone.",
  badSession: "The WhatsApp session was damaged and has been reset. Scan the QR code again to reconnect.",
  unreachable: "Can't reach WhatsApp right now. Select Reconnect to try again.",
};

/** "94771234567:12@s.whatsapp.net" → "+94771234567" */
export function phoneFromJid(jid: string | undefined): string | null {
  const digits = jid?.split("@")[0]?.split(":")[0];
  return digits && /^\d{6,15}$/.test(digits) ? `+${digits}` : null;
}

/** "+94771234567" → "94771234567@s.whatsapp.net" */
export const jidFromE164 = (e164: string) => `${e164.replace(/\D/g, "")}@s.whatsapp.net`;

let latestVersion: WAVersion | undefined;
async function waVersion(): Promise<WAVersion | undefined> {
  if (latestVersion) return latestVersion;
  try {
    const v = await fetchLatestBaileysVersion();
    if (v.isLatest !== undefined) latestVersion = v.version;
  } catch {
    // fall back to the version bundled with the library
  }
  return latestVersion;
}

export const baileysFactory: WaSocketFactory = ({ auth, logger, version }) =>
  makeWASocket({
    auth: { creds: auth.creds, keys: makeCacheableSignalKeyStore(auth.keys, logger) },
    logger,
    ...(version ? { version } : {}),
    browser: Browsers.macOS("Chrome"),
    markOnlineOnConnect: false, // the phone keeps getting notifications
    syncFullHistory: false, // the portal never reads chats
    shouldIgnoreJid: (jid) => !jid.endsWith("@s.whatsapp.net") && !jid.endsWith("@lid"),
    getMessage: async () => undefined,
  }) as unknown as WaSocket;

export class WaSessions {
  private sessions = new Map<string, Session>();
  /** The library's own logs mention phone numbers, so they stay off. */
  private libLogger: Logger = pino({ level: "silent" });
  /** Called for delivery receipts of messages sent from the portal (set by the send service). */
  onMessageStatus: WaStatusListener | null = null;
  /** Called for text messages people send to the company's number (set by the broadcast service: STOP). */
  onIncomingText: WaIncomingListener | null = null;

  constructor(
    private db: Db,
    private env: Env,
    private log: Pick<Logger, "info" | "warn" | "error">,
    private factory: WaSocketFactory = baileysFactory,
    private resolveVersion: () => Promise<WAVersion | undefined> = waVersion,
  ) {}

  /** Live state for the UI (memory) — falls back to "linked but offline" when a session is stored. */
  async live(companyId: string): Promise<WaLive> {
    const s = this.sessions.get(companyId);
    if (s) return { state: s.state, qr: s.state === "qr" ? s.qr : null, qrExpired: s.qrExpired };
    return { state: (await hasWaSession(this.db, companyId)) ? "offline" : "not_linked", qr: null, qrExpired: false };
  }

  /** WhatsApp is turned off in this process (WHATSAPP_ENABLED=false): another instance holds the links. */
  private assertEnabled() {
    if (!this.env.WHATSAPP_ENABLED) {
      throw new HttpError(409, "WhatsApp is turned off on this server (WHATSAPP_ENABLED=false). Use the live portal to connect or disconnect it.", {
        reason: "wa_disabled",
      });
    }
  }

  /** Starts a QR pairing, or reopens a stored session. Safe to call repeatedly. */
  async connect(companyId: string): Promise<WaLive> {
    this.assertEnabled();
    const s = this.sessions.get(companyId);
    if (s && ["starting", "qr", "connected", "reconnecting"].includes(s.state)) return this.live(companyId);
    await this.open(companyId);
    return this.live(companyId);
  }

  /** Reopens a stored session (company enabled again); does nothing when the company never linked. */
  async resume(companyId: string): Promise<void> {
    if (!this.env.WHATSAPP_ENABLED) return;
    if (this.sessions.has(companyId) || !(await hasWaSession(this.db, companyId))) return;
    await this.open(companyId);
  }

  /** Reconnects every stored session (API start-up). */
  async restoreAll(): Promise<number> {
    if (!this.env.WHATSAPP_ENABLED) return 0;
    const ids = await companiesWithWaSession(this.db);
    await Promise.all(ids.map((id) => this.open(id).catch((err) => this.log.error({ err, companyId: id }, "whatsapp restore failed"))));
    return ids.length;
  }

  private session(companyId: string): Session {
    let s = this.sessions.get(companyId);
    if (!s) {
      s = { sock: null, state: "starting", qr: null, qrExpired: false, attempt: 0, timer: null, generation: 0, closing: false };
      this.sessions.set(companyId, s);
    }
    return s;
  }

  private async open(companyId: string): Promise<void> {
    const s = this.session(companyId);
    if (s.timer) clearTimeout(s.timer);
    s.timer = null;
    const gen = ++s.generation;
    s.state = s.attempt > 0 ? "reconnecting" : "starting";
    s.qr = null;
    s.closing = false;

    const { state: auth, saveCreds } = await dbAuthState(this.db, this.env.ENCRYPTION_KEY, companyId);
    const paired = Boolean(auth.creds.me);
    if (!paired) s.qrExpired = false;
    const sock = this.factory({ auth, logger: this.libLogger, version: await this.resolveVersion() });
    if (gen !== s.generation) {
      void sock.end(undefined);
      return;
    }
    s.sock = sock;

    sock.ev.on("creds.update", () => {
      // Nothing is stored until the phone has scanned the code (creds.me is set on pairing),
      // so an abandoned QR code never looks like a linked device.
      if (!auth.creds.me) return;
      saveCreds().catch((err) => this.log.error({ err, companyId }, "whatsapp creds save failed"));
    });
    sock.ev.on("messages.update", (updates) => {
      if (gen !== s.generation || !this.onMessageStatus) return;
      for (const u of updates) {
        const status = u.update?.status;
        if (!u.key?.fromMe || !u.key.id || typeof status !== "number") continue;
        try {
          this.onMessageStatus(companyId, u.key.id, status);
        } catch (err) {
          this.log.error({ err, companyId }, "whatsapp receipt handling failed");
        }
      }
    });
    sock.ev.on("messages.upsert", ({ messages, type }) => {
      if (gen !== s.generation || !this.onIncomingText || type !== "notify") return;
      for (const m of messages ?? []) {
        if (m.key?.fromMe) continue;
        const from = incomingPhone(m.key);
        const text = incomingText(m);
        if (!from || text === null) continue;
        try {
          this.onIncomingText(companyId, from, text);
        } catch (err) {
          this.log.error({ err, companyId }, "whatsapp incoming message handling failed");
        }
      }
    });
    sock.ev.on("connection.update", (u) => {
      if (gen !== s.generation) return;
      void this.onUpdate(companyId, s, sock, u, Boolean(auth.creds.me)).catch((err) =>
        this.log.error({ err, companyId }, "whatsapp connection update failed"),
      );
    });
  }

  private async onUpdate(companyId: string, s: Session, sock: WaSocket, u: Partial<ConnectionState>, paired: boolean) {
    if (u.qr) {
      s.state = "qr";
      s.qr = await QRCode.toDataURL(u.qr, { margin: 1, width: 288, errorCorrectionLevel: "M" });
      return;
    }

    if (u.connection === "open") {
      s.state = "connected";
      s.qr = null;
      s.qrExpired = false;
      s.attempt = 0;
      const phone = phoneFromJid(sock.user?.id);
      await markWaConnected(this.db, companyId, phone, sock.user?.verifiedName || sock.user?.name || null);
      this.log.info({ companyId, phone: maskPhone(phone) }, "whatsapp connected");
      return;
    }

    if (u.connection !== "close") return;
    s.sock = null;
    s.qr = null;
    const code = (u.lastDisconnect?.error as { output?: { statusCode?: number } } | undefined)?.output?.statusCode;

    if (s.closing) return; // logout in progress

    if (code === DisconnectReason.restartRequired) {
      // Normal right after the QR code is scanned: open again with the new credentials.
      s.attempt = 0;
      await this.open(companyId);
      return;
    }

    if (!paired) {
      // Pairing ended without a scan (QR codes ran out, or the network dropped).
      await clearWaSession(this.db, companyId); // any keys written while pairing
      s.state = "not_linked";
      s.qrExpired = true;
      return;
    }

    if (code === DisconnectReason.loggedOut || code === DisconnectReason.badSession) {
      await this.forget(companyId, code === DisconnectReason.loggedOut ? MESSAGES.loggedOut : MESSAGES.badSession);
      this.log.warn({ companyId, code }, "whatsapp session ended");
      return;
    }

    if (code === DisconnectReason.connectionReplaced || code === DisconnectReason.forbidden) {
      s.state = "offline";
      await this.recordError(companyId, code === DisconnectReason.forbidden ? MESSAGES.forbidden : MESSAGES.replaced);
      this.log.warn({ companyId, code }, "whatsapp connection stopped");
      return;
    }

    s.attempt += 1;
    if (s.attempt > MAX_RECONNECTS) {
      s.state = "offline";
      s.attempt = 0;
      await this.recordError(companyId, MESSAGES.unreachable);
      this.log.warn({ companyId, code }, "whatsapp gave up reconnecting");
      return;
    }
    s.state = "reconnecting";
    s.timer = setTimeout(() => {
      s.timer = null;
      void this.open(companyId).catch((err) => this.log.error({ err, companyId }, "whatsapp reconnect failed"));
    }, backoffMs(s.attempt));
    s.timer.unref?.();
  }

  private async recordError(companyId: string, message: string) {
    await updateWa(this.db, companyId, { wa_last_error: message, wa_last_error_at: new Date() });
  }

  /** Deletes the stored session and the number shown in the portal. */
  private async forget(companyId: string, error: string | null) {
    const s = this.sessions.get(companyId);
    if (s?.timer) clearTimeout(s.timer);
    this.sessions.delete(companyId);
    await clearWaSession(this.db, companyId);
    await updateWa(this.db, companyId, {
      wa_display_number: null,
      wa_profile_name: null,
      wa_connected_at: null,
      wa_last_error: error,
      wa_last_error_at: error ? new Date() : null,
    });
  }

  /** Unlinks the device on the phone (when online) and deletes the session. */
  async logout(companyId: string): Promise<void> {
    // The session is shared with the instance that holds the link: deleting it would unlink the phone there.
    this.assertEnabled();
    const s = this.sessions.get(companyId);
    if (s) {
      s.closing = true;
      s.generation++;
      if (s.sock) {
        try {
          if (s.state === "connected") await s.sock.logout();
          else await s.sock.end(undefined);
        } catch {
          // already closed; the stored session is deleted below either way
        }
      }
    }
    await this.forget(companyId, null);
    this.log.info({ companyId }, "whatsapp logged out");
  }

  /** Stops the company's connection without unlinking (company disabled, API shutting down). */
  async stop(companyId: string): Promise<void> {
    const s = this.sessions.get(companyId);
    if (!s) return;
    s.closing = true;
    s.generation++;
    if (s.timer) clearTimeout(s.timer);
    this.sessions.delete(companyId);
    try {
      await s.sock?.end(undefined);
    } catch {
      // ignore
    }
  }

  async shutdown(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((id) => this.stop(id)));
  }

  private connected(companyId: string): WaSocket {
    const s = this.sessions.get(companyId);
    if (!s?.sock || s.state !== "connected") {
      throw new HttpError(409, "WhatsApp isn't connected. Open Settings → WhatsApp and connect it first.", { reason: "wa_not_connected" });
    }
    return s.sock;
  }

  /** WhatsApp address of a number, or null when the number doesn't use WhatsApp. */
  async lookup(companyId: string, e164: string): Promise<string | null> {
    const sock = this.connected(companyId);
    const [hit] = (await sock.onWhatsApp(e164.replace(/\D/g, ""))) ?? [];
    return hit?.exists ? hit.jid : null;
  }

  /**
   * Which of these numbers (E.164) use WhatsApp, in one request to WhatsApp. A number WhatsApp
   * doesn't mention counts as not on WhatsApp.
   */
  async lookupMany(companyId: string, e164s: string[]): Promise<Map<string, boolean>> {
    const sock = this.connected(companyId);
    const out = new Map(e164s.map((p) => [p, false]));
    if (!e164s.length) return out;
    const hits = (await sock.onWhatsApp(...e164s.map((p) => p.replace(/\D/g, "")))) ?? [];
    for (const h of hits) {
      const p = phoneFromJid(h.jid);
      if (p && out.has(p) && h.exists) out.set(p, true);
    }
    return out;
  }

  /** Sends a message and returns WhatsApp's message id. */
  async send(companyId: string, jid: string, content: AnyMessageContent): Promise<string> {
    const sock = this.connected(companyId);
    const msg = await sock.sendMessage(jid, content);
    const id = msg?.key?.id;
    if (!id) throw new HttpError(502, "WhatsApp didn't accept the message. Try again in a moment.");
    return id;
  }
}
