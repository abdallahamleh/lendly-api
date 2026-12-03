import type { UserRow } from "../db/schema.js";

export interface PublicUser {
  id: string;
  email: string;
  name: string | null;
  emailVerified: boolean;
  isLender: boolean;
  phoneNumber: string | null;
  isOnboarded: boolean;
  authProvider: "local" | "google";
  packetaDefaultPickupPointId: string | null;
  packetaDefaultPickupPointName: string | null;
  isAdmin: boolean;
}

export function toPublicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    emailVerified: user.emailVerified,
    isLender: user.isLender,
    phoneNumber: user.phoneNumber,
    isOnboarded: user.isOnboarded,
    authProvider: user.authProvider,
    packetaDefaultPickupPointId: user.packetaDefaultPickupPointId,
    packetaDefaultPickupPointName: user.packetaDefaultPickupPointName,
    // The frontend shows the admin page only to admins; requireAdmin
    // enforces it again server-side.
    isAdmin: user.isAdmin,
  };
}
