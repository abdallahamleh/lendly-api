// Real client, not wired in; the app runs against MockPacketProvider.
import { XMLBuilder, XMLParser } from "fast-xml-parser";
import type { PacketProvider, CreatePacketInput, PacketStatusState } from "./packet-provider.js";

// Packeta REST/XML: POST an XML document whose root element is the method name.
const PACKETA_REST_URL = "https://www.zasilkovna.cz/api/rest";
const PACKETA_TIMEOUT_MS = 15_000;

// Packeta limits name and surname to 32 characters.
const MAX_NAME_LENGTH = 32;

// The part of `fetch` we use; injected so tests never hit the network.
export type PacketaFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal },
) => Promise<{
  ok: boolean;
  status: number;
  text(): Promise<string>;
}>;

export interface PacketaPacketProviderOptions {
  apiPassword: string;
  eshop: string;
}

const builder = new XMLBuilder({ format: false });
// Keep values as strings: packet ids are too large for JS numbers.
const parser = new XMLParser({ ignoreAttributes: true, trimValues: true, parseTagValue: false });

const PRAGUE_TZ = "Europe/Prague";

// Prague's UTC offset (ms) at the given instant: +1 h in CET, +2 h in CEST.
function pragueOffsetMsAt(instantMs: number): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: PRAGUE_TZ,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(instantMs));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  const wallClockReadAsUtc = Date.UTC(
    get("year"),
    get("month") - 1,
    get("day"),
    get("hour"),
    get("minute"),
    get("second"),
  );
  return wallClockReadAsUtc - instantMs;
}

// Prague wall-clock time to a UTC instant, independent of the server's time zone.
// Two passes, so a time close to a DST change still comes out right.
function pragueLocalToUtc(y: number, mo: number, d: number, h: number, mi: number, s: number): Date {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const afterFirstPass = guess - pragueOffsetMsAt(guess);
  const afterSecondPass = guess - pragueOffsetMsAt(afterFirstPass);
  return new Date(afterSecondPass);
}

// Packeta's dateTime (Y-m-d\TH:i:s) has no zone; Prague local time is assumed.
// Returns null for a missing or unparseable value.
function parsePragueDateTime(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(value);
  if (!match) return null;
  const [, y, mo, d, h, mi, s] = match;
  return pragueLocalToUtc(Number(y), Number(mo), Number(d), Number(h), Number(mi), Number(s));
}

// storedUntil is a bare date: the last day the Z-BOX holds the packet (Prague midnight).
function parsePragueDate(value: string): Date | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const [, y, mo, d] = match;
  return pragueLocalToUtc(Number(y), Number(mo), Number(d), 0, 0, 0);
}

export class PacketaPacketProvider implements PacketProvider {
  constructor(
    private readonly fetchFn: PacketaFetch,
    private readonly options: PacketaPacketProviderOptions,
  ) {}

  async createPacket(input: CreatePacketInput): Promise<{ packetId: string; barcode: string | null }> {
    // Packeta needs a name and a surname: split on the first space; a one-word name fills both.
    const spaceIndex = input.recipientName.indexOf(" ");
    const name = spaceIndex === -1 ? input.recipientName : input.recipientName.slice(0, spaceIndex);
    const surname = spaceIndex === -1 ? input.recipientName : input.recipientName.slice(spaceIndex + 1);

    const packetAttributes = {
      number: input.bookingId.replace(/-/g, ""),
      name: name.slice(0, MAX_NAME_LENGTH),
      surname: surname.slice(0, MAX_NAME_LENGTH),
      email: input.recipientEmail,
      addressId: input.addressId,
      eshop: this.options.eshop,
      value: input.valueCzk,
      currency: "CZK",
      weight: input.weight,
    };

    const body = this.parseResponse(await this.call("createPacket", { packetAttributes }));
    const id = body.id;
    if (typeof id !== "string" || id === "") {
      throw new Error(`Packeta createPacket response did not include an id: ${JSON.stringify(body)}`);
    }
    // Prefer the readable barcodeText. A missing barcode doesn't throw: the packet
    // already exists, and a retry would create a duplicate.
    const barcodeText = body.barcodeText;
    const barcode = body.barcode;
    const resolvedBarcode =
      typeof barcodeText === "string" && barcodeText !== ""
        ? barcodeText
        : typeof barcode === "string" && barcode !== ""
          ? barcode
          : null;
    return { packetId: id, barcode: resolvedBarcode };
  }

  async getPacketStatus(packetId: string): Promise<PacketStatusState> {
    const body = this.parseResponse(await this.call("packetStatus", { packetId }));
    const statusCode = body.statusCode;
    if (statusCode === undefined || statusCode === null || statusCode === "") {
      throw new Error(`Packeta packetStatus response did not include a statusCode: ${JSON.stringify(body)}`);
    }
    const status = Number(statusCode);
    if (Number.isNaN(status)) {
      throw new Error(`Packeta packetStatus response had a non-numeric statusCode: ${JSON.stringify(statusCode)}`);
    }
    const at = typeof body.dateTime === "string" ? parsePragueDateTime(body.dateTime) : null;
    const storedUntil = typeof body.storedUntil === "string" ? parsePragueDate(body.storedUntil) : null;
    return { status, at, storedUntil };
  }

  // CancelNotAllowedFault means the packet is already in the network: not_cancellable, not an error.
  async cancelPacket(packetId: string): Promise<"cancelled" | "not_cancellable"> {
    const xmlText = await this.call("cancelPacket", { packetId });
    const { rootKey, body } = this.parseXml(xmlText);
    if (this.isFault(rootKey, body)) {
      if (this.faultName(rootKey, body) === "CancelNotAllowedFault") return "not_cancellable";
      throw new Error(this.formatFault(rootKey as string, body));
    }
    return "cancelled";
  }

  // The label PDF, one A6 label per page. The base64 PDF is the root element's text,
  // so it skips parseResponse().
  async getLabelPdf(packetId: string): Promise<Buffer> {
    const xmlText = await this.call("packetLabelPdf", { packetId, format: "A6 on A6", offset: 0 });
    const { rootKey, body } = this.parseXml(xmlText);
    if (this.isFault(rootKey, body)) {
      throw new Error(this.formatFault(rootKey as string, body));
    }
    const base64 =
      typeof body === "string"
        ? body
        : body && typeof body === "object" && typeof (body as Record<string, unknown>).result === "string"
          ? ((body as Record<string, unknown>).result as string)
          : undefined;
    if (!base64) {
      throw new Error(`Packeta packetLabelPdf response did not include label data: ${JSON.stringify(body)}`);
    }
    return Buffer.from(base64, "base64");
  }

  private async call(method: string, params: Record<string, unknown>): Promise<string> {
    const xml = builder.build({ [method]: { apiPassword: this.options.apiPassword, ...params } });
    const requestBody = `<?xml version="1.0" encoding="UTF-8"?>\n${xml}`;

    const res = await this.fetchFn(PACKETA_REST_URL, {
      method: "POST",
      headers: { "Content-Type": "text/xml" },
      body: requestBody,
      // A hung Packeta must throw (the callers' unavailable path), not hang the request.
      signal: AbortSignal.timeout(PACKETA_TIMEOUT_MS),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`Packeta API HTTP ${res.status}: ${text}`);
    }
    return text;
  }

  // Packeta answers with the bare return type or a <response><result> envelope; both work.
  // Any root ending in "Fault" is an error; attribute faults are found by their {name, fault} shape.
  private parseResponse(xmlText: string): Record<string, unknown> {
    const { rootKey, body } = this.parseXml(xmlText);

    if (this.isFault(rootKey, body)) {
      throw new Error(this.formatFault(rootKey as string, body));
    }

    if (body && typeof body === "object" && "result" in (body as Record<string, unknown>)) {
      return (body as Record<string, unknown>).result as Record<string, unknown>;
    }
    return (body as Record<string, unknown> | undefined) ?? {};
  }

  private parseXml(xmlText: string): { rootKey: string | undefined; body: unknown } {
    const parsed = parser.parse(xmlText) as Record<string, unknown>;
    const rootKey = Object.keys(parsed).find((key) => key !== "?xml");
    const body = rootKey ? parsed[rootKey] : undefined;
    return { rootKey, body };
  }

  private isFault(rootKey: string | undefined, body: unknown): boolean {
    if (rootKey && rootKey.endsWith("Fault")) return true;
    if (body && typeof body === "object") {
      const b = body as Record<string, unknown>;
      if ("fault" in b || "faultstring" in b) return true;
      if (typeof b.status === "string" && b.status.toLowerCase() !== "ok") return true;
    }
    return false;
  }

  // The fault's name, from either response shape.
  private faultName(rootKey: string | undefined, body: unknown): string | undefined {
    if (rootKey && rootKey.endsWith("Fault")) return rootKey;
    if (body && typeof body === "object") {
      const b = body as Record<string, unknown>;
      if (typeof b.fault === "string" && b.fault) return b.fault;
      if (typeof b.faultstring === "string") {
        const match = /([A-Za-z]+Fault)\b/.exec(b.faultstring);
        if (match) return match[1];
      }
    }
    return undefined;
  }

  private formatFault(rootKey: string, body: unknown): string {
    const attributeFaults = this.findAttributeFaults(body);
    if (attributeFaults.length > 0) {
      const details = attributeFaults.map((f) => `${f.name}: ${f.fault}`).join("; ");
      return `Packeta API rejected the request (${rootKey}): ${details}`;
    }
    if (body && typeof body === "object") {
      // REST envelope: <response><status>fault</status><fault>Name</fault><string>message</string>
      const b = body as Record<string, unknown>;
      const name = typeof b.fault === "string" && b.fault ? b.fault : undefined;
      const message = typeof b.string === "string" && b.string ? b.string : undefined;
      if (name || message) {
        return `Packeta API error (${name ?? rootKey}): ${message ?? "no message"}`;
      }
    }
    if (body && typeof body === "object" && typeof (body as Record<string, unknown>).faultstring === "string") {
      return `Packeta API error (${rootKey}): ${(body as Record<string, unknown>).faultstring as string}`;
    }
    return `Packeta API returned a fault: ${rootKey}`;
  }

  private findAttributeFaults(value: unknown): { name: string; fault: string }[] {
    if (Array.isArray(value)) {
      return value.flatMap((item) => this.findAttributeFaults(item));
    }
    if (value && typeof value === "object") {
      const obj = value as Record<string, unknown>;
      if (typeof obj.name === "string" && typeof obj.fault === "string") {
        return [{ name: obj.name, fault: obj.fault }];
      }
      return Object.values(obj).flatMap((v) => this.findAttributeFaults(v));
    }
    return [];
  }
}
