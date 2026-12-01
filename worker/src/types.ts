export interface Env {
  DB: D1Database;
  SIGNATURES: R2Bucket;
  ASSETS: Fetcher;
  SHARED_SECRET: string;
  ADMIN_PASSWORD: string;
  SIGNING_CLOSED: string;
  FORCE_HTTPS: string;
}

export interface Signer {
  id: number;
  token: string;
  email: string;
  name: string;
  created_at: string;
  seq: number | null;
  signed_at: string | null;
  sign_count: number;
  sheet_synced: number;
}

export const signatureKey = (id: number) => `signatures/${id}.png`;
