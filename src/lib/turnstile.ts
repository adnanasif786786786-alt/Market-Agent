/**
 * Cloudflare Turnstile verification for the public sign-in form.
 *
 * Turnstile is optional: with no `TURNSTILE_SECRET_KEY` the widget is not rendered and nothing is
 * checked, so a deployment without it still works. Once the secret is set the check is mandatory —
 * a sign-in without a token, or with one Turnstile rejects, is refused before the password is read,
 * so the widget cannot be bypassed by posting to the API directly.
 */

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export const TURNSTILE_SCRIPT_ORIGIN = 'https://challenges.cloudflare.com';

export class TurnstileError extends Error {}

export interface TurnstileResult {
  success: boolean;
  codes: string[];
}

export async function verifyTurnstile(
  secret: string,
  token: string,
  ip: string | null,
  fetchImpl: typeof fetch = fetch.bind(globalThis),
): Promise<TurnstileResult> {
  const form = new URLSearchParams({ secret, response: token });
  if (ip) form.set('remoteip', ip);
  let r: Response;
  try {
    r = await fetchImpl(VERIFY_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
  } catch (e) {
    // Turnstile being unreachable must not turn into an open door; it is reported as a failure.
    throw new TurnstileError(`the human check could not be reached (${(e as Error)?.name ?? 'Error'})`);
  }
  if (!r.ok) throw new TurnstileError(`the human check failed to respond (${r.status})`);
  const body = (await r.json()) as { success?: boolean; 'error-codes'?: string[] };
  return { success: body.success === true, codes: body['error-codes'] ?? [] };
}
