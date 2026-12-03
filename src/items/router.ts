import { Router, type Request, type Response } from "express";
import multer from "multer";
import { eq, and, ne, or, ilike, gte, lte, sql, desc, asc, inArray, exists, notExists, isNull } from "drizzle-orm";
import { z } from "zod";
import type { db as dbType } from "../db/client.js";
import {
  items,
  itemPhotos,
  bookings,
  users,
  itemCategoryEnum,
  itemHandoverMethodEnum,
  type ItemRow,
} from "../db/schema.js";
import { validateBody, noNul, NO_NUL_MESSAGE, escapeLikePattern, photoStorageUnavailable } from "../http.js";
import { requireAuth, type AuthedRequest } from "../auth/require-auth.js";
import { requireLender } from "../auth/require-lender.js";
import { requireVerifiedEmail } from "../auth/require-verified-email.js";
import { requirePayoutReady } from "../connect/require-payout-ready.js";
import { toItemDetail, toItemSummaries } from "./item-response.js";
import { toPublicBooking } from "../bookings/booking-response.js";
import { buildQuote, QuoteError } from "../bookings/quote.js";
import { requestBooking, withdrawItem } from "../bookings/transitions.js";
import { isValidPickupDate, MAX_PICKUP_DAYS_AHEAD, MIN_PICKUP_DAYS_AHEAD } from "../bookings/pickup-date.js";
import {
  OUT_STATUSES,
  BLOCKING_STATUSES,
  MIN_PRICE_PER_DAY_CZK,
  MAX_AWAITING_PAYMENT_PER_CUSTOMER,
  DECISION_WINDOW_MS,
} from "../bookings/statuses.js";
import { sendBookingRequestEmail, sendBookingRejectedEmail, fireAndForget, type Mailer } from "../mail/mailer.js";
import type { PhotoStorage } from "../storage/photo-storage.js";

const ALLOWED_PHOTO_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

// The declared type is the browser's claim, so the file's first bytes must match its signature.
function hasImageSignature(buffer: Buffer, mimetype: string): boolean {
  const startsWith = (bytes: number[], offset = 0) =>
    buffer.length >= offset + bytes.length && bytes.every((byte, i) => buffer[offset + i] === byte);
  switch (mimetype) {
    case "image/jpeg":
      return startsWith([0xff, 0xd8, 0xff]);
    case "image/png":
      return startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case "image/webp":
      return buffer.toString("latin1", 0, 4) === "RIFF" && buffer.toString("latin1", 8, 12) === "WEBP";
    default:
      return false;
  }
}

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_PHOTO_MIME_TYPES.has(file.mimetype)) {
      cb(null, true);
    } else {
      (req as { photoTypeRejected?: boolean }).photoTypeRejected = true;
      cb(null, false);
    }
  },
});

const categoryValues = itemCategoryEnum.enumValues;
const MAX_ITEM_PHOTOS = 5;
const handoverMethodValues = itemHandoverMethodEnum.enumValues;
const idParamSchema = z.uuid();

// Thrown inside the photo-upload transaction when the item is at the cap.
class PhotoCapExceededError extends Error {}

const createBookingSchema = z.object({
  days: z.number().int().positive(),
  // Packeta pickup-point ids are numeric.
  packetaCustomerPickupPointId: z
    .string()
    .regex(/^\d{1,12}$/)
    .optional(),
  packetaCustomerPickupPointName: z.string().min(1).max(200).refine(noNul, NO_NUL_MESSAGE).optional(),
  // YYYY-MM-DD; the range is checked in the route (it depends on "now").
  preferredPickupDate: z.string().optional(),
});

const searchQuerySchema = z.object({
  q: z.string().refine(noNul, NO_NUL_MESSAGE).trim().min(1).optional(),
  category: z
    .union([z.enum(categoryValues), z.array(z.enum(categoryValues))])
    .optional()
    .transform((value) => (value === undefined ? undefined : Array.isArray(value) ? value : [value])),
  minPrice: z.coerce.number().int().nonnegative().max(100000).optional(),
  maxPrice: z.coerce.number().int().nonnegative().max(100000).optional(),
  limit: z.coerce.number().int().positive().max(100).default(20),
  offset: z.coerce.number().int().nonnegative().default(0),
});

// Trimmed, at most 200 characters; empty means none (null).
const pickupAddressSchema = z
  .string()
  .refine(noNul, NO_NUL_MESSAGE)
  .trim()
  .max(200)
  .transform((value) => value || null);

const createItemSchema = z.object({
  title: z.string().min(1).max(200).refine(noNul, NO_NUL_MESSAGE),
  description: z.string().min(1).max(5000).refine(noNul, NO_NUL_MESSAGE),
  category: z.enum(categoryValues),
  pricePerDayCzk: z.number().int().min(MIN_PRICE_PER_DAY_CZK).max(100000),
  handoverMethod: z.enum(handoverMethodValues),
  location: z.string().min(1).max(200).refine(noNul, NO_NUL_MESSAGE),
  pickupAddress: pickupAddressSchema.optional(),
});

const updateItemSchema = createItemSchema.partial();

export function createItemsRouter(db: typeof dbType, photoStorage: PhotoStorage, mailer: Mailer): Router {
  const router = Router();

  // Retire and pause both withdraw the item; the declined customers are emailed here, after commit.
  async function withdraw(
    itemId: string,
    target: "retired" | "maintenance",
    conflictError: (current: string) => string,
  ): Promise<{ item: ItemRow } | { conflict: string }> {
    const result = await withdrawItem({ db }, itemId, target);
    if (!result.ok) return { conflict: conflictError(result.conflict) };
    for (const email of result.declinedEmails) {
      fireAndForget(sendBookingRejectedEmail(mailer, email, result.item.title, "item_withdrawn"), "booking-rejected");
    }
    return { item: result.item };
  }

  // Shared preamble of the lender-only item actions: parse id, find, 404/403.
  async function findOwnedItem(req: Request, res: Response) {
    const parsedId = idParamSchema.safeParse(req.params.id);
    const [existing] = parsedId.success ? await db.select().from(items).where(eq(items.id, parsedId.data)) : [];
    if (!existing || existing.status === "retired") {
      res.status(404).json({ error: "Item not found" });
      return null;
    }
    if (existing.lenderId !== (req as AuthedRequest).userId) {
      res.status(403).json({ error: "Not your item" });
      return null;
    }
    return existing;
  }

  router.post(
    "/",
    requireAuth(db),
    requireVerifiedEmail(db),
    requireLender(db),
    requirePayoutReady(db),
    validateBody(createItemSchema),
    async (req, res) => {
      const body = req.body as z.infer<typeof createItemSchema>;
      const { userId } = req as AuthedRequest;

      const [item] = await db
        .insert(items)
        .values({
          lenderId: userId,
          title: body.title,
          description: body.description,
          category: body.category,
          pricePerDayCzk: body.pricePerDayCzk,
          handoverMethod: body.handoverMethod,
          location: body.location,
          pickupAddress: body.pickupAddress ?? null,
        })
        .returning();

      res.status(201).json({ item: await toItemDetail(db, item, true) });
    },
  );

  router.get("/mine", requireAuth(db), async (req, res) => {
    const { userId } = req as AuthedRequest;
    const rows = await db
      .select()
      .from(items)
      .where(eq(items.lenderId, userId))
      .orderBy(desc(items.createdAt), asc(items.id));
    res.status(200).json({ items: await toItemSummaries(db, rows) });
  });

  // Listing details are for logged-in users; search (GET /) stays public.
  router.get("/:id", requireAuth(db), async (req, res) => {
    const parsedId = idParamSchema.safeParse(req.params.id);
    if (!parsedId.success) {
      res.status(404).json({ error: "Item not found" });
      return;
    }

    const [item] = await db.select().from(items).where(eq(items.id, parsedId.data));
    if (!item) {
      res.status(404).json({ error: "Item not found" });
      return;
    }

    const isOwner = (req as AuthedRequest).userId === item.lenderId;

    // A blocked lender's listings are hidden like paused ones.
    const [lender] = await db.select({ blockedAt: users.blockedAt }).from(users).where(eq(users.id, item.lenderId));
    if (!isOwner && (item.status !== "available" || lender?.blockedAt)) {
      res.status(404).json({ error: "Item not found" });
      return;
    }

    res.status(200).json({ item: await toItemDetail(db, item, isOwner) });
  });

  router.get("/", async (req, res) => {
    const parsed = searchQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid query parameters" });
      return;
    }
    const { q, category, minPrice, maxPrice, limit, offset } = parsed.data;

    // Search hides out items and items whose lender can't be paid or is blocked;
    // GET /items/mine and GET /items/:id still return them.
    const conditions = [
      eq(items.status, "available"),
      exists(
        db
          .select({ one: sql`1` })
          .from(users)
          .where(and(eq(users.id, items.lenderId), eq(users.stripePayoutsEnabled, true), isNull(users.blockedAt))),
      ),
      notExists(
        db
          .select({ one: sql`1` })
          .from(bookings)
          .where(and(eq(bookings.itemId, items.id), inArray(bookings.status, OUT_STATUSES))),
      ),
    ];
    if (q) {
      const escapedQ = escapeLikePattern(q);
      conditions.push(or(ilike(items.title, `%${escapedQ}%`), ilike(items.description, `%${escapedQ}%`))!);
    }
    if (category && category.length > 0) conditions.push(inArray(items.category, category));
    if (minPrice !== undefined) conditions.push(gte(items.pricePerDayCzk, minPrice));
    if (maxPrice !== undefined) conditions.push(lte(items.pricePerDayCzk, maxPrice));

    const rows = await db
      .select()
      .from(items)
      .where(and(...conditions))
      .orderBy(desc(items.createdAt), asc(items.id))
      .limit(limit)
      .offset(offset);

    const [{ count }] = await db
      .select({ count: sql`count(*)`.mapWith(Number) })
      .from(items)
      .where(and(...conditions));

    res.status(200).json({ items: await toItemSummaries(db, rows), total: count });
  });

  router.patch(
    "/:id",
    requireAuth(db),
    requireVerifiedEmail(db),
    requireLender(db),
    validateBody(updateItemSchema),
    async (req, res) => {
      const existing = await findOwnedItem(req, res);
      if (!existing) return;

      const updates = req.body as z.infer<typeof updateItemSchema>;

      if (updates.handoverMethod !== undefined && updates.handoverMethod !== existing.handoverMethod) {
        const [blockingBooking] = await db
          .select({ id: bookings.id })
          .from(bookings)
          .where(and(eq(bookings.itemId, existing.id), inArray(bookings.status, BLOCKING_STATUSES)));
        if (blockingBooking) {
          res.status(409).json({
            error: "Can't change the handover method while this item has an open request or booking",
            code: "handover_method_locked",
          });
          return;
        }
      }

      const [updated] = await db
        .update(items)
        .set({ ...updates, updatedAt: new Date() })
        .where(and(eq(items.id, existing.id), ne(items.status, "retired")))
        .returning();

      if (!updated) {
        // The item was retired by a concurrent request between our read and this write.
        res.status(404).json({ error: "Item not found" });
        return;
      }

      res.status(200).json({ item: await toItemDetail(db, updated, true) });
    },
  );

  router.delete("/:id", requireAuth(db), requireVerifiedEmail(db), requireLender(db), async (req, res) => {
    const existing = await findOwnedItem(req, res);
    if (!existing) return;

    const result = await withdraw(
      existing.id,
      "retired",
      () => "This listing has an accepted booking or is out, so it can't be retired",
    );
    if ("conflict" in result) {
      res.status(409).json({ error: result.conflict });
      return;
    }
    res.status(200).json({ item: await toItemDetail(db, result.item, true) });
  });

  // Pause: like retire (not while out, declines pending requests) but reversible.
  // A paused item is hidden and can't be requested or accepted.
  router.post("/:id/pause", requireAuth(db), requireVerifiedEmail(db), requireLender(db), async (req, res) => {
    const existing = await findOwnedItem(req, res);
    if (!existing) return;

    const result = await withdraw(existing.id, "maintenance", (current) =>
      current === "maintenance"
        ? "This listing is already paused"
        : "This listing has an accepted booking or is out, so it can't be paused",
    );
    if ("conflict" in result) {
      res.status(409).json({ error: result.conflict });
      return;
    }
    res.status(200).json({ item: await toItemDetail(db, result.item, true) });
  });

  router.post("/:id/resume", requireAuth(db), requireVerifiedEmail(db), requireLender(db), async (req, res) => {
    const existing = await findOwnedItem(req, res);
    if (!existing) return;

    const [resumed] = await db
      .update(items)
      .set({ status: "available", updatedAt: new Date() })
      .where(and(eq(items.id, existing.id), eq(items.status, "maintenance")))
      .returning();
    if (!resumed) {
      res.status(409).json({ error: "This listing isn't paused" });
      return;
    }
    res.status(200).json({ item: await toItemDetail(db, resumed, true) });
  });

  router.post(
    "/:id/photos",
    requireAuth(db),
    requireVerifiedEmail(db),
    requireLender(db),
    upload.single("photo"),
    async (req, res) => {
      const existing = await findOwnedItem(req, res);
      if (!existing) return;

      if (!req.file) {
        if ((req as { photoTypeRejected?: boolean }).photoTypeRejected) {
          res.status(400).json({ error: "Photos must be JPEG, PNG or WebP" });
          return;
        }
        res.status(400).json({ error: "No photo uploaded" });
        return;
      }
      if (!hasImageSignature(req.file.buffer, req.file.mimetype)) {
        res.status(400).json({ error: "Photos must be JPEG, PNG or WebP" });
        return;
      }

      // Upload before the transaction; on the cap it's deleted again.
      let url: string;
      try {
        url = await photoStorage.uploadPhoto(req.file.buffer, req.file.mimetype);
      } catch (err) {
        console.error(`[storage] Failed to upload a photo for item ${existing.id}:`, err);
        photoStorageUnavailable(res);
        return;
      }

      try {
        await db.transaction(async (tx) => {
          // Lock the item row so concurrent uploads serialize on the cap check.
          await tx.select({ id: items.id }).from(items).where(eq(items.id, existing.id)).for("update");

          const [{ maxPosition, photoCount }] = await tx
            .select({
              maxPosition: sql`coalesce(max(${itemPhotos.position}), -1)`.mapWith(Number),
              photoCount: sql`count(*)`.mapWith(Number),
            })
            .from(itemPhotos)
            .where(eq(itemPhotos.itemId, existing.id));

          if (photoCount >= MAX_ITEM_PHOTOS) {
            throw new PhotoCapExceededError();
          }

          await tx.insert(itemPhotos).values({ itemId: existing.id, url, position: maxPosition + 1 });
        });
      } catch (err) {
        if (err instanceof PhotoCapExceededError) {
          await photoStorage.deletePhoto(url).catch(console.error);
          res.status(400).json({ error: `A listing can have at most ${MAX_ITEM_PHOTOS} photos` });
          return;
        }
        throw err;
      }

      res.status(201).json({ item: await toItemDetail(db, existing, true) });
    },
  );

  router.delete(
    "/:id/photos/:photoId",
    requireAuth(db),
    requireVerifiedEmail(db),
    requireLender(db),
    async (req, res) => {
      const existing = await findOwnedItem(req, res);
      if (!existing) return;

      const parsedPhotoId = idParamSchema.safeParse(req.params.photoId);
      const [photo] = parsedPhotoId.success
        ? await db
            .select()
            .from(itemPhotos)
            .where(and(eq(itemPhotos.id, parsedPhotoId.data), eq(itemPhotos.itemId, existing.id)))
        : [];
      if (!photo) {
        res.status(404).json({ error: "Photo not found" });
        return;
      }

      try {
        await photoStorage.deletePhoto(photo.url);
      } catch (err) {
        console.error(`[storage] Failed to delete photo ${photo.id}:`, err);
        photoStorageUnavailable(res);
        return;
      }
      await db.delete(itemPhotos).where(eq(itemPhotos.id, photo.id));

      res.status(200).json({ item: await toItemDetail(db, existing, true) });
    },
  );

  router.post(
    "/:id/bookings",
    requireAuth(db),
    requireVerifiedEmail(db),
    validateBody(createBookingSchema),
    async (req, res) => {
      const parsedId = idParamSchema.safeParse(req.params.id);
      if (!parsedId.success) {
        res.status(404).json({ error: "Item not found" });
        return;
      }

      const [item] = await db.select().from(items).where(eq(items.id, parsedId.data));
      const [lender] = item ? await db.select().from(users).where(eq(users.id, item.lenderId)) : [];
      if (!item || item.status !== "available" || !lender || lender.blockedAt) {
        res.status(404).json({ error: "Item not found" });
        return;
      }

      const { userId } = req as AuthedRequest;
      const {
        days,
        packetaCustomerPickupPointId: pointId,
        packetaCustomerPickupPointName: pointName,
        preferredPickupDate,
      } = req.body as z.infer<typeof createBookingSchema>;
      if (item.lenderId === userId) {
        res.status(403).json({ error: "You cannot book your own listing" });
        return;
      }

      const [customer] = await db.select().from(users).where(eq(users.id, userId));
      if (!customer?.isOnboarded) {
        res.status(403).json({ error: "Please complete onboarding before booking" });
        return;
      }

      if (item.handoverMethod === "box_fitting" && !pointId) {
        res.status(400).json({ error: "Choose a Z-BOX for this item" });
        return;
      }

      if (preferredPickupDate !== undefined) {
        if (item.handoverMethod === "box_fitting") {
          res.status(400).json({ error: "A pickup day only applies to in-person handover." });
          return;
        }
        if (!isValidPickupDate(preferredPickupDate, new Date())) {
          res.status(400).json({
            error: `Choose a pickup day ${MIN_PICKUP_DAYS_AHEAD}–${MAX_PICKUP_DAYS_AHEAD} days from today, or agree it over text.`,
          });
          return;
        }
      }

      if (!lender.stripePayoutsEnabled) {
        res.status(409).json({ error: "This lender can't accept bookings yet", code: "lender_not_payout_ready" });
        return;
      }

      const [{ awaitingPaymentCount }] = await db
        .select({ awaitingPaymentCount: sql`count(*)`.mapWith(Number) })
        .from(bookings)
        .where(and(eq(bookings.customerId, userId), eq(bookings.status, "awaiting_payment")));
      if (awaitingPaymentCount >= MAX_AWAITING_PAYMENT_PER_CUSTOMER) {
        res.status(409).json({
          error: "You have too many unpaid requests. Pay or let one expire before requesting another.",
          code: "too_many_unpaid",
        });
        return;
      }

      let quote;
      try {
        quote = buildQuote({ pricePerDayCzk: item.pricePerDayCzk, days });
      } catch (err) {
        if (err instanceof QuoteError) {
          res.status(400).json({ error: err.message });
          return;
        }
        throw err;
      }

      const result = await requestBooking(
        { db },
        {
          itemId: item.id,
          lenderId: item.lenderId,
          customerId: userId,
          rentalDays: days,
          rentalFeeCzk: quote.rentalFeeCzk,
          commissionCzk: quote.commissionCzk,
          pointId,
          pointName,
          preferredPickupDate: preferredPickupDate ?? null,
        },
      );
      if (!result.ok) {
        if (result.code === "not_found") {
          res.status(404).json({ error: "Item not found" });
          return;
        }
        if (result.code === "item_unavailable") {
          res.status(409).json({ error: "This item is currently out", code: "item_unavailable" });
          return;
        }
        res.status(409).json({ error: "You already requested this item" });
        return;
      }
      const { booking } = result;

      if (lender.email) {
        const deadline = new Date(booking.createdAt.getTime() + DECISION_WINDOW_MS);
        fireAndForget(
          sendBookingRequestEmail(mailer, lender.email, item.title, deadline, booking.id, booking.preferredPickupDate),
          "booking-request",
        );
      }

      res.status(201).json({ booking: await toPublicBooking(db, booking, userId) });
    },
  );

  return router;
}
