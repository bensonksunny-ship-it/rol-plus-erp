// Server-only Firebase Admin SDK singleton.
// Never import this from a "use client" file.
import { getApps, initializeApp, cert, type App } from "firebase-admin/app";
import { getAuth, type Auth } from "firebase-admin/auth";
import { getFirestore, type Firestore } from "firebase-admin/firestore";
import { getStorage, type Storage } from "firebase-admin/storage";

const ADMIN_APP_NAME = "rol-plus-erp-admin";

function getAdminApp(): App {
  const existing = getApps().find(a => a.name === ADMIN_APP_NAME);
  if (existing) return existing;
  const projectId = process.env.FIREBASE_ADMIN_PROJECT_ID ?? process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_ADMIN_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_ADMIN_PRIVATE_KEY?.replace(/\\n/g, "\n");
  if (!projectId || !clientEmail || !privateKey) {
    throw new Error("Firebase Admin credentials are not configured.");
  }
  return initializeApp(
    { credential: cert({ projectId, clientEmail, privateKey }), storageBucket: process.env.FIREBASE_STORAGE_BUCKET ?? "rol-plus-erp.firebasestorage.app" },
    ADMIN_APP_NAME,
  );
}

export function adminAuth(): Auth { return getAuth(getAdminApp()); }
export function adminDb(): Firestore { return getFirestore(getAdminApp()); }
export function adminStorage(): Storage { return getStorage(getAdminApp()); }
