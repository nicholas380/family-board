import { GoogleAuth } from "google-auth-library";

/**
 * Access tokens for Google APIs from Application Default Credentials.
 * On Cloud Run that's the service's own account (family-board-runner), via
 * the metadata server: no key files. Locally, `gcloud auth application-default login`.
 */
export type GetAccessToken = () => Promise<string>;

export const SCOPES = {
  calendar: "https://www.googleapis.com/auth/calendar.events",
  docsReadOnly: "https://www.googleapis.com/auth/documents.readonly",
  /** The settings Sheet (#231). */
  sheetsReadOnly: "https://www.googleapis.com/auth/spreadsheets.readonly",
  /** The settings Sheet's house file (#231): a service account only sees files shared with it. */
  driveReadOnly: "https://www.googleapis.com/auth/drive.readonly",
  /** For signJwt on the service account itself (IAM Credentials API). */
  iam: "https://www.googleapis.com/auth/iam",
  storage: "https://www.googleapis.com/auth/devstorage.read_write",
  /** Speech-to-Text has no narrower scope. */
  cloudPlatform: "https://www.googleapis.com/auth/cloud-platform",
} as const;

export function googleAccessToken(scopes: string[]): GetAccessToken {
  const auth = new GoogleAuth({ scopes });
  return async () => {
    const token = await auth.getAccessToken();
    if (!token) throw new Error("Google credentials returned no access token");
    return token;
  };
}

/**
 * The service account the service runs as (family-board-runner on Cloud Run),
 * read from Application Default Credentials. Used to sign JWTs for Gmail.
 */
export function serviceAccountEmail(): () => Promise<string> {
  const auth = new GoogleAuth();
  let email: Promise<string> | null = null;
  return () => {
    email ??= auth.getCredentials().then((c) => {
      if (!c.client_email) throw new Error("Can't tell which service account this is running as");
      return c.client_email;
    });
    email.catch(() => {
      email = null;
    });
    return email;
  };
}
