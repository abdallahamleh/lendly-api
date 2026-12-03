import { describe, it, expect, vi } from "vitest";
import { PacketaPacketProvider } from "./packeta-packet-provider.js";
import type { CreatePacketInput } from "./packet-provider.js";

// Builds a minimal fetch-like stub that always resolves with the given XML
// body, regardless of what it's called with, and records every call.
function stubFetch(responses: Array<{ ok?: boolean; status?: number; body: string }>) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  let i = 0;
  const fn = vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    const response = responses[Math.min(i, responses.length - 1)];
    i += 1;
    return {
      ok: response.ok ?? true,
      status: response.status ?? 200,
      text: async () => response.body,
    } as Response;
  });
  return { fn, calls };
}

const baseInput: CreatePacketInput = {
  bookingId: "booking_123",
  leg: "dropoff",
  recipientName: "Jane Doe",
  recipientEmail: "jane@example.com",
  addressId: "95",
  weight: 2,
  valueCzk: 1500,
};

describe("PacketaPacketProvider", () => {
  describe("createPacket", () => {
    it("POSTs a createPacket XML request with the expected fields and parses the id from the response", async () => {
      const { fn, calls } = stubFetch([
        {
          body: `<?xml version="1.0"?><response><status>ok</status><result><id>123456789</id><barcode>Z123456789</barcode><barcodeText>Z 123 456 789</barcodeText></result></response>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "secret-pw", eshop: "MyEshop" });

      const result = await provider.createPacket(baseInput);

      expect(result).toEqual({ packetId: "123456789", barcode: "Z 123 456 789" });
      expect(fn).toHaveBeenCalledTimes(1);
      const { url, init } = calls[0];
      expect(url).toBe("https://www.zasilkovna.cz/api/rest");
      expect(init?.method).toBe("POST");
      const body = String(init?.body);
      expect(body).toContain("<createPacket>");
      expect(body).toContain("<apiPassword>secret-pw</apiPassword>");
      expect(body).toContain("<packetAttributes>");
      expect(body).toContain("<number>booking_123</number>");
      expect(body).toContain("<name>Jane</name>");
      expect(body).toContain("<surname>Doe</surname>");
      expect(body).toContain("<email>jane@example.com</email>");
      expect(body).toContain("<addressId>95</addressId>");
      expect(body).toContain("<eshop>MyEshop</eshop>");
      expect(body).toContain("<value>1500</value>");
      expect(body).toContain("<currency>CZK</currency>");
      expect(body).toContain("<weight>2</weight>");
    });

    it("splits recipientName on the first space only, putting everything after it into surname", async () => {
      const { fn, calls } = stubFetch([
        { body: `<PacketIdDetail><id>1</id><barcode>Z1</barcode><barcodeText>Z 1</barcodeText></PacketIdDetail>` },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      await provider.createPacket({ ...baseInput, recipientName: "Jane van der Berg" });

      const body = String(calls[0].init?.body);
      expect(body).toContain("<name>Jane</name>");
      expect(body).toContain("<surname>van der Berg</surname>");
    });

    it("sends the full name as both name and surname when recipientName has no space", async () => {
      const { fn, calls } = stubFetch([
        { body: `<PacketIdDetail><id>1</id><barcode>Z1</barcode><barcodeText>Z 1</barcodeText></PacketIdDetail>` },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      await provider.createPacket({ ...baseInput, recipientName: "Cher" });

      const body = String(calls[0].init?.body);
      expect(body).toContain("<name>Cher</name>");
      expect(body).toContain("<surname>Cher</surname>");
    });

    it("throws with the field-level fault text when the response is a PacketAttributesFault", async () => {
      const { fn } = stubFetch([
        {
          body: `<?xml version="1.0"?><PacketAttributesFault><attributes><name>email</name><fault>Invalid email address.</fault></attributes><attributes><name>weight</name><fault>Weight is required.</fault></attributes></PacketAttributesFault>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      await expect(provider.createPacket(baseInput)).rejects.toThrow(/email.*Invalid email address/s);
      await expect(provider.createPacket(baseInput)).rejects.toThrow(/weight.*Weight is required/s);
    });

    it("falls back to the barcode field when barcodeText is absent", async () => {
      const { fn } = stubFetch([{ body: `<PacketIdDetail><id>42</id><barcode>Z42</barcode></PacketIdDetail>` }]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.createPacket(baseInput);

      expect(result).toEqual({ packetId: "42", barcode: "Z42" });
    });

    it("degrades to a null barcode (without throwing) when the response has an id but neither barcodeText nor barcode — the packet already exists at Packeta and its id must still be persisted", async () => {
      const { fn } = stubFetch([{ body: `<PacketIdDetail><id>42</id></PacketIdDetail>` }]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.createPacket(baseInput);

      expect(result).toEqual({ packetId: "42", barcode: null });
    });
  });

  describe("getLabelPdf", () => {
    it("POSTs a packetLabelPdf XML request with the expected fields and decodes the base64 PDF from the response", async () => {
      const pdfBytes = Buffer.from("%PDF-1.4 fake label bytes");
      const { fn, calls } = stubFetch([
        {
          body: `<?xml version="1.0"?><response><status>ok</status><result>${pdfBytes.toString("base64")}</result></response>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "secret-pw", eshop: "MyEshop" });

      const result = await provider.getLabelPdf("123456789");

      expect(result).toEqual(pdfBytes);
      expect(fn).toHaveBeenCalledTimes(1);
      const body = String(calls[0].init?.body);
      expect(body).toContain("<packetLabelPdf>");
      expect(body).toContain("<apiPassword>secret-pw</apiPassword>");
      expect(body).toContain("<packetId>123456789</packetId>");
      expect(body).toContain("<format>A6 on A6</format>");
      expect(body).toContain("<offset>0</offset>");
    });

    it("decodes a bare base64-text-rooted response (no result envelope) just as well", async () => {
      const pdfBytes = Buffer.from("%PDF-1.4 another fake label");
      const { fn } = stubFetch([{ body: `<packetLabelPdf>${pdfBytes.toString("base64")}</packetLabelPdf>` }]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.getLabelPdf("1");

      expect(result).toEqual(pdfBytes);
    });

    it("throws with the fault text when the packet id is unknown", async () => {
      const { fn } = stubFetch([{ body: `<?xml version="1.0"?><PacketIdFault></PacketIdFault>` }]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      await expect(provider.getLabelPdf("not-a-real-id")).rejects.toThrow(/PacketIdFault/);
    });
  });

  describe("getPacketStatus", () => {
    it("POSTs a packetStatus XML request and parses the numeric statusCode from the response", async () => {
      const { fn, calls } = stubFetch([
        {
          body: `<?xml version="1.0"?><response><status>ok</status><result><dateTime>2026-09-23T12:00:00</dateTime><statusCode>5</statusCode><codeText>delivered</codeText><statusText>Ready for pickup</statusText><branchId>1</branchId><destinationBranchId>1</destinationBranchId></result></response>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "secret-pw", eshop: "MyEshop" });

      const result = await provider.getPacketStatus("123456789");

      // 2026-09-23 is CEST (UTC+2) in Prague, so 12:00 local is 10:00 UTC.
      expect(result).toEqual({ status: 5, at: new Date(Date.UTC(2026, 8, 23, 10, 0, 0)), storedUntil: null });
      expect(fn).toHaveBeenCalledTimes(1);
      const body = String(calls[0].init?.body);
      expect(body).toContain("<packetStatus>");
      expect(body).toContain("<apiPassword>secret-pw</apiPassword>");
      expect(body).toContain("<packetId>123456789</packetId>");
    });

    it("parses a bare CurrentStatusRecord-rooted response (no result envelope) just as well", async () => {
      const { fn } = stubFetch([
        {
          body: `<CurrentStatusRecord><statusCode>7</statusCode><codeText>delivered</codeText></CurrentStatusRecord>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.getPacketStatus("1");

      expect(result).toEqual({ status: 7, at: null, storedUntil: null });
    });

    it("parses dateTime as Europe/Prague local time into `at` (CEST, UTC+2, summer)", async () => {
      const { fn } = stubFetch([
        {
          body: `<?xml version="1.0"?><response><status>ok</status><result><dateTime>2026-07-15T12:00:00</dateTime><statusCode>2</statusCode></result></response>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.getPacketStatus("1");

      expect(result.at).toEqual(new Date(Date.UTC(2026, 6, 15, 10, 0, 0)));
    });

    it("parses dateTime as Europe/Prague local time into `at` (CET, UTC+1, winter)", async () => {
      const { fn } = stubFetch([
        {
          body: `<?xml version="1.0"?><response><status>ok</status><result><dateTime>2026-01-15T12:00:00</dateTime><statusCode>2</statusCode></result></response>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.getPacketStatus("1");

      expect(result.at).toEqual(new Date(Date.UTC(2026, 0, 15, 11, 0, 0)));
    });

    it("returns at: null for an unparseable dateTime instead of throwing", async () => {
      const { fn } = stubFetch([
        {
          body: `<?xml version="1.0"?><response><status>ok</status><result><dateTime>not-a-date</dateTime><statusCode>2</statusCode></result></response>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.getPacketStatus("1");

      expect(result.at).toBeNull();
    });

    it("parses storedUntil as a Prague-local calendar date (CET, UTC+1)", async () => {
      const { fn } = stubFetch([
        {
          body: `<?xml version="1.0"?><response><status>ok</status><result><dateTime>2026-01-15T12:00:00</dateTime><statusCode>5</statusCode><storedUntil>2026-01-17</storedUntil></result></response>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.getPacketStatus("1");

      // 2026-01-17 00:00 Prague local (CET, UTC+1) = 2026-01-16 23:00 UTC.
      expect(result.storedUntil).toEqual(new Date(Date.UTC(2026, 0, 16, 23, 0, 0)));
    });

    // a single "guess, then correct once" pass can use
    // the wrong offset when the wall-clock time falls near a DST boundary
    // (the offset AT THE GUESS can differ from the offset at the corrected
    // instant). Europe/Prague's 2026 transitions, confirmed independently:
    // spring-forward 2026-03-29 01:00 UTC (02:00 CET -> 03:00 CEST),
    // fall-back 2026-10-25 01:00 UTC (03:00 CEST -> 02:00 CET).
    it("parses dateTime correctly for a local time on the spring-forward (CET->CEST) transition day itself", async () => {
      const { fn } = stubFetch([
        {
          body: `<?xml version="1.0"?><response><status>ok</status><result><dateTime>2026-03-29T01:30:00</dateTime><statusCode>2</statusCode></result></response>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.getPacketStatus("1");

      // 01:30 local on 2026-03-29 is still CET (+1) — the jump to CEST
      // happens at 02:00 local that day — so this is 2026-03-29T00:30:00Z.
      // A single-correction-pass implementation gets this wrong.
      expect(result.at).toEqual(new Date(Date.UTC(2026, 2, 29, 0, 30, 0)));
    });

    it("parses dateTime correctly for a local time on the fall-back (CEST->CET) transition day itself", async () => {
      const { fn } = stubFetch([
        {
          body: `<?xml version="1.0"?><response><status>ok</status><result><dateTime>2026-10-25T01:30:00</dateTime><statusCode>2</statusCode></result></response>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.getPacketStatus("1");

      // 01:30 local on 2026-10-25 is still CEST (+2) — the fall-back to CET
      // happens at 03:00 CEST that day — so this is 2026-10-24T23:30:00Z
      // (the previous UTC calendar day). A single-correction-pass
      // implementation gets this wrong too.
      expect(result.at).toEqual(new Date(Date.UTC(2026, 9, 24, 23, 30, 0)));
    });
  });

  describe("cancelPacket", () => {
    it("POSTs a cancelPacket XML request and resolves 'cancelled' on success (Packeta returns nothing)", async () => {
      const { fn, calls } = stubFetch([{ body: `<?xml version="1.0"?><response><status>ok</status></response>` }]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "secret-pw", eshop: "MyEshop" });

      const result = await provider.cancelPacket("123456789");

      expect(result).toBe("cancelled");
      expect(fn).toHaveBeenCalledTimes(1);
      const body = String(calls[0].init?.body);
      expect(body).toContain("<cancelPacket>");
      expect(body).toContain("<apiPassword>secret-pw</apiPassword>");
      expect(body).toContain("<packetId>123456789</packetId>");
    });

    it("maps CancelNotAllowedFault to 'not_cancellable' rather than throwing", async () => {
      const { fn } = stubFetch([{ body: `<?xml version="1.0"?><CancelNotAllowedFault></CancelNotAllowedFault>` }]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.cancelPacket("123456789");

      expect(result).toBe("not_cancellable");
    });

    // the REST envelope shape (rootKey "response", the fault
    // name inside a `<fault>` field) must be recognized too, not just a bare
    // `<CancelNotAllowedFault>` root — otherwise this refusal was
    // misclassified as an unknown error (503 instead of the correct 409).
    it("maps CancelNotAllowedFault to 'not_cancellable' when it arrives inside the <response> envelope, not as the XML root", async () => {
      const { fn } = stubFetch([
        {
          body: `<?xml version="1.0"?><response><status>fault</status><fault>CancelNotAllowedFault</fault><string>Packet already submitted</string></response>`,
        },
      ]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      const result = await provider.cancelPacket("123456789");

      expect(result).toBe("not_cancellable");
    });

    it("throws for PacketIdFault (an unknown packet id is not 'not_cancellable')", async () => {
      const { fn } = stubFetch([{ body: `<?xml version="1.0"?><PacketIdFault></PacketIdFault>` }]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      await expect(provider.cancelPacket("not-a-real-id")).rejects.toThrow(/PacketIdFault/);
    });

    it("throws a clear error when the HTTP response itself is not ok (e.g. a 500)", async () => {
      const { fn } = stubFetch([{ ok: false, status: 500, body: "internal server error" }]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      await expect(provider.cancelPacket("1")).rejects.toThrow(/500/);
    });
  });

  describe("fault handling generally", () => {
    it("throws with the fault text included (not a generic parse error) for a fault with no field detail", async () => {
      const { fn } = stubFetch([{ body: `<?xml version="1.0"?><PacketIdFault></PacketIdFault>` }]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      await expect(provider.getPacketStatus("not-a-real-id")).rejects.toThrow(/PacketIdFault/);
    });

    it("throws a clear error when the HTTP response itself is not ok", async () => {
      const { fn } = stubFetch([{ ok: false, status: 500, body: "internal server error" }]);
      const provider = new PacketaPacketProvider(fn, { apiPassword: "pw", eshop: "MyEshop" });

      await expect(provider.getPacketStatus("1")).rejects.toThrow(/500/);
    });
  });
});

describe("PacketaPacketProvider report fixes", () => {
  const opts = { apiPassword: "pw", eshop: "shop" };

  it("puts the fault name and string of a REST envelope fault into the error", async () => {
    const { fn } = stubFetch([
      {
        body: "<response><status>fault</status><fault>IncorrectApiPasswordFault</fault><string>Incorrect apiPassword</string></response>",
      },
    ]);
    const provider = new PacketaPacketProvider(fn, opts);
    await expect(provider.createPacket(baseInput)).rejects.toThrow(
      "Packeta API error (IncorrectApiPasswordFault): Incorrect apiPassword",
    );
  });

  it("truncates name/surname to 32 chars and sends the booking id without hyphens", async () => {
    const { fn, calls } = stubFetch([{ body: "<response><status>ok</status><result><id>1</id></result></response>" }]);
    const provider = new PacketaPacketProvider(fn, opts);
    const long = "A".repeat(40);
    await provider.createPacket({
      ...baseInput,
      bookingId: "123e4567-e89b-12d3-a456-426614174000",
      recipientName: `${long} ${long}`,
    });
    const body = calls[0].init?.body as string;
    expect(body).toContain(`<name>${"A".repeat(32)}</name>`);
    expect(body).toContain(`<surname>${"A".repeat(32)}</surname>`);
    expect(body).toContain("<number>123e4567e89b12d3a456426614174000</number>");
  });

  it("passes an abort signal so a hung request times out", async () => {
    const { fn, calls } = stubFetch([{ body: "<response><status>ok</status><result><id>1</id></result></response>" }]);
    await new PacketaPacketProvider(fn, opts).createPacket(baseInput);
    expect(calls[0].init?.signal).toBeInstanceOf(AbortSignal);
  });
});
