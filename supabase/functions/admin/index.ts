// =====================================================================
//  Edge Function "admin" – Benutzerverwaltung für den Chef
//  Im Supabase-Dashboard: Edge Functions → "Deploy a new function" →
//  "Via Editor", Name: admin, diesen Code einfügen, "Deploy".
//
//  Läuft auf dem Supabase-Server mit dem geheimen Service-Role-Schlüssel
//  (der nie in den Browser gelangt). Jede Anfrage wird geprüft:
//  nur ein angemeldeter, nicht gesperrter Chef mit gültiger Sitzung darf.
//  Jede Aktion landet im Protokoll.
// =====================================================================
import { createClient } from 'npm:@supabase/supabase-js@2.120.0';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY')!;
// Muss zur Einstellung USER_EMAIL_DOMAIN in public/index.html passen
const EMAIL_DOMAIN = Deno.env.get('USER_EMAIL_DOMAIN') ?? 'sebs-druck.example.com';
// Webseiten, die diese Funktion aufrufen dürfen (kommagetrennt)
const ALLOWED_ORIGINS = (Deno.env.get('ALLOWED_ORIGINS') ??
  'https://duo-frozenpixel.github.io,http://localhost:8080').split(',').map((s) => s.trim());

const USERNAME_RE = /^[a-z0-9_.-]{3,32}$/;
const MIN_PASSWORD = 10;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const service = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false, autoRefreshToken: false } });

function cors(origin: string | null): Record<string, string> {
  const allow = origin && ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0];
  return {
    'Access-Control-Allow-Origin': allow,
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Vary': 'Origin',
  };
}

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

async function log(actor: { id: string; username: string }, action: string, target: string, details: Record<string, unknown> = {}) {
  const { error } = await service.from('activity_log').insert({
    actor_id: actor.id, actor_name: actor.username, action, target, details,
  });
  if (error) console.error('Protokoll fehlgeschlagen', error);
}

async function getProfile(id: string) {
  if (typeof id !== 'string' || !UUID_RE.test(id)) throw new HttpError(400, 'Ungültige Benutzer-ID.');
  const { data, error } = await service.from('profiles').select('*').eq('id', id).maybeSingle();
  if (error) throw new HttpError(500, error.message);
  if (!data) throw new HttpError(404, 'Benutzer nicht gefunden.');
  return data;
}

async function adminCount(): Promise<number> {
  const { count } = await service.from('profiles').select('id', { count: 'exact', head: true })
    .eq('role', 'admin').eq('locked', false);
  return count ?? 0;
}

function checkPassword(pw: unknown): string {
  if (typeof pw !== 'string' || pw.length < MIN_PASSWORD || pw.length > 72)
    throw new HttpError(400, `Passwort: ${MIN_PASSWORD} bis 72 Zeichen.`);
  return pw;
}

async function revokeSessions(id: string): Promise<boolean> {
  const { error } = await service.rpc('admin_revoke_sessions', { p_user: id });
  if (error) console.error('Sitzungen beenden fehlgeschlagen', error);
  return !error;
}

Deno.serve(async (req) => {
  const headers = { ...cors(req.headers.get('origin')), 'Content-Type': 'application/json' };
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers });

  try {
    if (req.method !== 'POST') throw new HttpError(405, 'Nur POST.');
    const origin = req.headers.get('origin');
    if (origin && !ALLOWED_ORIGINS.includes(origin)) throw new HttpError(403, 'Herkunft nicht erlaubt.');

    // --- Wer ruft an? Nur ein aktiver Chef mit gültiger Sitzung
    const authHeader = req.headers.get('Authorization') ?? '';
    const caller = createClient(SUPABASE_URL, ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const { data: isAdmin, error: adminErr } = await caller.rpc('is_admin');
    if (adminErr || isAdmin !== true) throw new HttpError(403, 'Nur für den Chef.');
    const { data: { user } } = await caller.auth.getUser();
    if (!user) throw new HttpError(401, 'Bitte erneut anmelden.');
    const me = await getProfile(user.id);

    const body = await req.json().catch(() => ({}));
    const action = String(body.action ?? '');

    switch (action) {
      case 'create': {
        const username = String(body.username ?? '').trim().toLowerCase();
        if (!USERNAME_RE.test(username)) throw new HttpError(400, 'Benutzername: 3–32 Zeichen (a–z, 0–9, _ . -).');
        const password = checkPassword(body.password);
        const role = body.role === 'admin' ? 'admin' : 'user';
        const { data: exists } = await service.from('profiles').select('id').eq('username', username).maybeSingle();
        if (exists) throw new HttpError(409, 'Diesen Benutzernamen gibt es schon.');
        const { data: created, error } = await service.auth.admin.createUser({
          email: `${username}@${EMAIL_DOMAIN}`, password, email_confirm: true,
          app_metadata: { username },
        });
        if (error || !created.user) throw new HttpError(400, error?.message ?? 'Anlegen fehlgeschlagen.');
        const { error: pErr } = await service.from('profiles').insert({ id: created.user.id, username, role });
        if (pErr) {
          await service.auth.admin.deleteUser(created.user.id);
          throw new HttpError(400, pErr.message);
        }
        await log(me, 'user.create', username, { rolle: role });
        return reply(200, { ok: true, id: created.user.id });
      }

      case 'set_password': {
        const target = await getProfile(body.id);
        const password = checkPassword(body.password);
        const { error } = await service.auth.admin.updateUserById(target.id, { password });
        if (error) throw new HttpError(400, error.message);
        if (target.id !== me.id) await revokeSessions(target.id); // alte Sitzungen des Benutzers beenden
        await log(me, 'user.password_reset', target.username);
        return reply(200, { ok: true });
      }

      case 'set_role': {
        const target = await getProfile(body.id);
        const role = body.role === 'admin' ? 'admin' : 'user';
        if (target.id === me.id && role !== 'admin') throw new HttpError(400, 'Du kannst dir selbst die Chef-Rolle nicht entziehen.');
        if (target.role === role) return reply(200, { ok: true });
        const { error } = await service.from('profiles').update({ role }).eq('id', target.id);
        if (error) throw new HttpError(400, error.message);
        await log(me, 'user.role', target.username, { rolle: [target.role, role] });
        return reply(200, { ok: true });
      }

      case 'lock':
      case 'unlock': {
        const target = await getProfile(body.id);
        const lock = action === 'lock';
        if (lock && target.id === me.id) throw new HttpError(400, 'Du kannst dich nicht selbst sperren.');
        if (lock && target.role === 'admin' && (await adminCount()) <= 1) throw new HttpError(400, 'Der letzte Chef kann nicht gesperrt werden.');
        const { error } = await service.from('profiles').update({ locked: lock }).eq('id', target.id);
        if (error) throw new HttpError(400, error.message);
        // Zusätzlich auf Login-Ebene sperren, damit keine neue Anmeldung möglich ist
        await service.auth.admin.updateUserById(target.id, { ban_duration: lock ? '876000h' : 'none' });
        if (lock) await revokeSessions(target.id);
        await log(me, lock ? 'user.lock' : 'user.unlock', target.username);
        return reply(200, { ok: true });
      }

      case 'signout': {
        const target = await getProfile(body.id);
        if (!(await revokeSessions(target.id))) throw new HttpError(500, 'Abmelden fehlgeschlagen. Tipp: Konto sperren wirkt immer sofort.');
        await log(me, 'user.signout', target.username);
        return reply(200, { ok: true });
      }

      case 'delete': {
        const target = await getProfile(body.id);
        if (target.id === me.id) throw new HttpError(400, 'Du kannst dich nicht selbst löschen.');
        if (target.role === 'admin' && (await adminCount()) <= 1) throw new HttpError(400, 'Der letzte Chef kann nicht gelöscht werden.');
        const { count } = await service.from('orders').select('id', { count: 'exact', head: true }).eq('user_id', target.id);
        // Dateien des Benutzers entfernen
        const { data: files } = await service.storage.from('models').list(target.id, { limit: 1000 });
        if (files?.length) await service.storage.from('models').remove(files.map((f) => `${target.id}/${f.name}`));
        const { error } = await service.auth.admin.deleteUser(target.id); // löscht Profil + Bestellungen mit
        if (error) throw new HttpError(400, error.message);
        await log(me, 'user.delete', target.username, { bestellungen: count ?? 0, dateien: files?.length ?? 0 });
        return reply(200, { ok: true });
      }

      default:
        throw new HttpError(400, 'Unbekannte Aktion.');
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    if (!(e instanceof HttpError)) console.error(e);
    return reply(status, { error: e instanceof HttpError ? e.message : 'Interner Fehler.' });
  }
});
