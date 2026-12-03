import { inArray, eq, asc, desc, and, sql } from "drizzle-orm";
import type { db as dbType } from "../db/client.js";
import { itemPhotos, bookings, reviews, users, type ItemRow } from "../db/schema.js";
import { OUT_STATUSES } from "../bookings/statuses.js";
import { COMMISSION_RATE } from "../bookings/quote.js";

export interface ItemSummary {
  id: string;
  lenderId: string;
  title: string;
  description: string;
  category: string;
  pricePerDayCzk: number;
  status: string;
  handoverMethod: string;
  location: string;
  photoUrl: string | null;
  availability: "available" | "out";
  dueAt: string | null;
  // Average rating (1 decimal), null when there are no reviews.
  ratingAverage: number | null;
  ratingCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ItemReview {
  rating: number;
  comment: string | null;
  authorFirstName: string | null;
  createdAt: string;
}

export interface ItemDetail {
  id: string;
  lenderId: string;
  title: string;
  description: string;
  category: string;
  pricePerDayCzk: number;
  status: string;
  handoverMethod: string;
  location: string;
  // Only for the item's lender; null for everyone else.
  pickupAddress: string | null;
  photos: { id: string; url: string }[];
  availability: "available" | "out";
  dueAt: string | null;
  rating: { average: number | null; count: number };
  // The newest MAX_ITEM_REVIEWS reviews.
  reviews: ItemReview[];
  // The platform's commission rate (COMMISSION_RATE).
  commissionRate: number;
  createdAt: string;
  updatedAt: string;
}

function baseFields(item: ItemRow) {
  return {
    id: item.id,
    lenderId: item.lenderId,
    title: item.title,
    description: item.description,
    category: item.category,
    pricePerDayCzk: item.pricePerDayCzk,
    status: item.status,
    handoverMethod: item.handoverMethod,
    location: item.location,
    createdAt: item.createdAt.toISOString(),
    updatedAt: item.updatedAt.toISOString(),
  };
}

const MAX_ITEM_REVIEWS = 20;

// Each item's cover photo URL: the photo with the lowest position.
export function coverPhotoByItem(photos: { itemId: string; position: number; url: string }[]): Map<string, string> {
  const cover = new Map<string, { position: number; url: string }>();
  for (const photo of photos) {
    const current = cover.get(photo.itemId);
    if (!current || photo.position < current.position) cover.set(photo.itemId, photo);
  }
  return new Map([...cover].map(([itemId, photo]) => [itemId, photo.url]));
}

// Average (1 decimal) and count of reviews per item, in one grouped query.
async function ratingsByItem(db: typeof dbType, itemIds: string[]) {
  const rows = await db
    .select({
      itemId: bookings.itemId,
      average: sql<string>`round(avg(${reviews.rating}), 1)`,
      count: sql`count(*)`.mapWith(Number),
    })
    .from(reviews)
    .innerJoin(bookings, eq(bookings.id, reviews.bookingId))
    .where(inArray(bookings.itemId, itemIds))
    .groupBy(bookings.itemId);
  return new Map(rows.map((row) => [row.itemId, { average: Number(row.average), count: row.count }]));
}

// The reviewer is shown by first name only.
function firstName(name: string | null): string | null {
  return name?.trim().split(/\s+/)[0] || null;
}

export async function toItemSummaries(db: typeof dbType, rows: ItemRow[]): Promise<ItemSummary[]> {
  if (rows.length === 0) return [];
  const ids = rows.map((row) => row.id);
  const photoByItem = coverPhotoByItem(await db.select().from(itemPhotos).where(inArray(itemPhotos.itemId, ids)));

  // At most one out booking per item (unique index), so a map lookup is enough.
  const outBookings = await db
    .select({ itemId: bookings.itemId, status: bookings.status, dueAt: bookings.dueAt })
    .from(bookings)
    .where(and(inArray(bookings.itemId, ids), inArray(bookings.status, OUT_STATUSES)));
  // dueAt is shown only while `active`; in `returning` it is already past.
  const outByItem = new Map(outBookings.map((b) => [b.itemId, b.status === "active" ? b.dueAt : null]));
  const ratingByItem = await ratingsByItem(db, ids);

  return rows.map((item) => ({
    ...baseFields(item),
    photoUrl: photoByItem.get(item.id) ?? null,
    availability: outByItem.has(item.id) ? "out" : "available",
    dueAt: outByItem.get(item.id)?.toISOString() ?? null,
    ratingAverage: ratingByItem.get(item.id)?.average ?? null,
    ratingCount: ratingByItem.get(item.id)?.count ?? 0,
  }));
}

export async function toItemDetail(db: typeof dbType, item: ItemRow, viewerIsOwner: boolean): Promise<ItemDetail> {
  const photos = await db
    .select()
    .from(itemPhotos)
    .where(eq(itemPhotos.itemId, item.id))
    .orderBy(asc(itemPhotos.position));

  const [outBooking] = await db
    .select({ status: bookings.status, dueAt: bookings.dueAt })
    .from(bookings)
    .where(and(eq(bookings.itemId, item.id), inArray(bookings.status, OUT_STATUSES)));

  const rating = (await ratingsByItem(db, [item.id])).get(item.id);
  const reviewRows = await db
    .select({ rating: reviews.rating, comment: reviews.comment, createdAt: reviews.createdAt, authorName: users.name })
    .from(reviews)
    .innerJoin(bookings, eq(bookings.id, reviews.bookingId))
    .innerJoin(users, eq(users.id, bookings.customerId))
    .where(eq(bookings.itemId, item.id))
    .orderBy(desc(reviews.createdAt), desc(reviews.id))
    .limit(MAX_ITEM_REVIEWS);

  return {
    ...baseFields(item),
    pickupAddress: viewerIsOwner ? item.pickupAddress : null,
    photos: photos.map((photo) => ({ id: photo.id, url: photo.url })),
    availability: outBooking ? "out" : "available",
    dueAt: outBooking?.status === "active" ? (outBooking.dueAt?.toISOString() ?? null) : null,
    rating: { average: rating?.average ?? null, count: rating?.count ?? 0 },
    reviews: reviewRows.map((review) => ({
      rating: review.rating,
      comment: review.comment,
      authorFirstName: firstName(review.authorName),
      createdAt: review.createdAt.toISOString(),
    })),
    commissionRate: COMMISSION_RATE,
  };
}
