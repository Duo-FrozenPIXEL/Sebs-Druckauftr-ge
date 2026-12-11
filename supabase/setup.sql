-- =====================================================================
--  3D-Druck-Service – Supabase-Datenbank
--  Einmal komplett im Supabase-Dashboard unter "SQL Editor" ausführen.
--  Das Skript kann gefahrlos erneut ausgeführt werden (idempotent).
--
--  Sicherheitsprinzip:
--  * Der "anon key" im Browser ist öffentlich. Geschützt wird alles über
--    Row Level Security (RLS): jede Tabelle hat RLS an, ohne passende
--    Policy gibt es keinen Zugriff.
--  * Nur Konten mit einem Eintrag in public.profiles haben überhaupt
--    Zugriff. Profile legt nur der Chef über die Edge Function "admin" an.
--  * Gesperrte Konten und abgemeldete Sitzungen verlieren sofort den Zugriff.
--  * Das Protokoll (activity_log) kann niemand ändern oder löschen.
-- =====================================================================

-- ---------------------------------------------------------------------
--  Tabellen
-- ---------------------------------------------------------------------
create table if not exists public.profiles (
  id          uuid primary key references auth.users (id) on delete cascade,
  username    text not null unique check (username ~ '^[a-z0-9_.-]{3,32}$'),
  role        text not null default 'user' check (role in ('admin', 'user')),
  locked      boolean not null default false,
  created_at  timestamptz not null default now(),
  last_login  timestamptz
);

-- Materialien und Abholorte (vom Chef unter "Einstellungen" pflegbar)
create table if not exists public.options (
  kind     text not null check (kind in ('material', 'location')),
  name     text not null check (char_length(name) between 1 and 40),
  density  numeric check (density is null or density between 0.5 and 3),  -- g/cm³ (nur Material)
  flow     numeric check (flow is null or flow between 1 and 40),         -- mm³/s (nur Material)
  active   boolean not null default true,
  sort     int not null default 0,
  primary key (kind, name),
  check (kind <> 'material' or (density is not null and flow is not null))
);

create table if not exists public.orders (
  id          uuid primary key default gen_random_uuid(),
  user_id     uuid not null references public.profiles (id) on delete cascade,
  file_path   text not null unique check (char_length(file_path) <= 200),
  file_name   text not null check (char_length(file_name) between 1 and 120),
  material    text not null,
  location    text not null,
  date        date not null,
  status      text not null default 'neu'
              check (status in ('neu', 'angenommen', 'im_druck', 'fertig', 'abgeholt', 'abgelehnt', 'storniert')),
  admin_note  text check (char_length(admin_note) <= 500),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index if not exists orders_user_idx on public.orders (user_id);
create index if not exists orders_date_idx on public.orders (date);

-- Schätzung (Dauer/Filament). Wird im Browser des Chefs aus der echten Datei
-- berechnet und nur für den Chef gespeichert – Kunden sehen und ändern sie nicht.
create table if not exists public.order_estimates (
  order_id        uuid primary key references public.orders (id) on delete cascade,
  duration_min    int not null check (duration_min between 0 and 100000),
  filament_g      numeric not null check (filament_g between 0 and 100000),
  filament_base_g numeric not null check (filament_base_g between 0 and 100000),
  size            numeric[] not null check (array_length(size, 1) = 3),
  fits            boolean not null,
  computed_at     timestamptz not null default now()
);

create table if not exists public.activity_log (
  id          bigint generated always as identity primary key,
  at          timestamptz not null default now(),
  actor_id    uuid,
  actor_name  text,
  action      text not null,
  target      text,
  details     jsonb not null default '{}'::jsonb
);
create index if not exists activity_log_at_idx on public.activity_log (at desc);
create index if not exists activity_log_action_idx on public.activity_log (action);

-- ---------------------------------------------------------------------
--  Hilfsfunktionen
-- ---------------------------------------------------------------------
-- Sitzung noch gültig? (Abmelden durch den Chef löscht die Sitzung)
create or replace function public.session_alive()
returns boolean language plpgsql stable security definer set search_path = '' as $$
declare sid uuid;
begin
  sid := nullif(auth.jwt() ->> 'session_id', '')::uuid;
  if sid is null then return false; end if;
  return exists (select 1 from auth.sessions s where s.id = sid);
exception when insufficient_privilege or undefined_table then
  return true;  -- falls auth.sessions nicht lesbar ist, bleibt die Sperre über "locked" wirksam
end $$;

create or replace function public.is_active()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles p where p.id = auth.uid() and not p.locked)
         and public.session_alive();
$$;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.profiles p where p.id = auth.uid() and not p.locked and p.role = 'admin')
         and public.session_alive();
$$;

create or replace function public.berlin_today()
returns date language sql stable set search_path = '' as $$
  select (now() at time zone 'Europe/Berlin')::date;
$$;

-- Interner Protokoll-Eintrag mit dem aktuell angemeldeten Benutzer als Akteur
create or replace function public.write_log(p_action text, p_target text, p_details jsonb)
returns void language plpgsql security definer set search_path = '' as $$
declare uname text;
begin
  select username into uname from public.profiles where id = auth.uid();
  insert into public.activity_log (actor_id, actor_name, action, target, details)
  values (auth.uid(), coalesce(uname, case when auth.uid() is null then 'System' else 'unbekannt' end),
          p_action, p_target, coalesce(p_details, '{}'::jsonb));
end $$;

-- ---------------------------------------------------------------------
--  Trigger
-- ---------------------------------------------------------------------
-- Protokoll: nur anhängen, nie ändern oder löschen
create or replace function public.log_is_append_only()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'Das Protokoll kann nicht geändert oder gelöscht werden.';
end $$;
drop trigger if exists activity_log_append_only on public.activity_log;
create trigger activity_log_append_only before update or delete on public.activity_log
  for each row execute function public.log_is_append_only();
drop trigger if exists activity_log_no_truncate on public.activity_log;
create trigger activity_log_no_truncate before truncate on public.activity_log
  for each statement execute function public.log_is_append_only();

-- Bestellungen prüfen (gilt auch, wenn jemand die API direkt benutzt)
create or replace function public.orders_guard()
returns trigger language plpgsql security definer set search_path = '' as $$
declare admin boolean := public.is_admin();
begin
  if tg_op = 'INSERT' then
    if not admin then
      new.user_id    := auth.uid();
      new.status     := 'neu';
      new.admin_note := null;
    end if;
    new.id := gen_random_uuid();
    new.created_at := now();
    if new.file_path is distinct from (new.user_id::text || '/' || split_part(new.file_path, '/', 2))
       or split_part(new.file_path, '/', 3) <> ''
       or lower(new.file_path) !~ '\.(stl|obj)$' then
      raise exception 'Ungültiger Dateipfad.';
    end if;
    if not exists (select 1 from public.options o where o.kind = 'material' and o.name = new.material and o.active) then
      raise exception 'Ungültiges Material.';
    end if;
    if not exists (select 1 from public.options o where o.kind = 'location' and o.name = new.location and o.active) then
      raise exception 'Ungültiger Ort.';
    end if;
    if not admin and (new.date < public.berlin_today() + 4 or new.date > public.berlin_today() + 365) then
      raise exception 'Das Wunschdatum ist nicht erlaubt (frühestens %).', to_char(public.berlin_today() + 4, 'DD.MM.YYYY');
    end if;
  elsif tg_op = 'UPDATE' then
    -- Fest: wem gehört der Auftrag, welche Datei, wann erstellt
    new.id := old.id; new.user_id := old.user_id; new.file_path := old.file_path;
    new.file_name := old.file_name; new.created_at := old.created_at;
    if not admin then
      -- einzige Ausnahme: Stornieren über cancel_order()
      if current_setting('app.cancel_order', true) = old.id::text
         and old.status = 'neu' and new.status = 'storniert' then
        new := old; new.status := 'storniert';
      else
        raise exception 'Nur der Chef kann Bestellungen ändern.';
      end if;
    end if;
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists orders_guard on public.orders;
create trigger orders_guard before insert or update on public.orders
  for each row execute function public.orders_guard();

-- Automatisches Protokoll für Bestellungen
create or replace function public.orders_log()
returns trigger language plpgsql security definer set search_path = '' as $$
declare owner text; d jsonb := '{}'::jsonb; r public.orders;
begin
  r := coalesce(new, old);
  select username into owner from public.profiles where id = r.user_id;
  if tg_op = 'INSERT' then
    perform public.write_log('order.create', r.file_name,
      jsonb_build_object('order_id', r.id, 'kunde', owner, 'material', r.material, 'ort', r.location, 'termin', r.date));
  elsif tg_op = 'UPDATE' then
    if new.status is distinct from old.status then d := d || jsonb_build_object('status', jsonb_build_array(old.status, new.status)); end if;
    if new.date is distinct from old.date then d := d || jsonb_build_object('termin', jsonb_build_array(old.date, new.date)); end if;
    if new.material is distinct from old.material then d := d || jsonb_build_object('material', jsonb_build_array(old.material, new.material)); end if;
    if new.location is distinct from old.location then d := d || jsonb_build_object('ort', jsonb_build_array(old.location, new.location)); end if;
    if new.admin_note is distinct from old.admin_note then d := d || jsonb_build_object('notiz', new.admin_note); end if;
    if d = '{}'::jsonb then return null; end if;
    perform public.write_log('order.update', r.file_name, d || jsonb_build_object('order_id', r.id, 'kunde', owner));
  else
    perform public.write_log('order.delete', r.file_name, jsonb_build_object('order_id', r.id, 'kunde', owner, 'status', r.status));
  end if;
  return null;
end $$;
drop trigger if exists orders_log on public.orders;
create trigger orders_log after insert or update or delete on public.orders
  for each row execute function public.orders_log();

-- Automatisches Protokoll für Einstellungen
create or replace function public.options_log()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  perform public.write_log('settings.' || lower(tg_op), coalesce(new.kind, old.kind) || ': ' || coalesce(new.name, old.name),
    jsonb_build_object('vorher', to_jsonb(old), 'nachher', to_jsonb(new)));
  return null;
end $$;
drop trigger if exists options_log on public.options;
create trigger options_log after insert or update or delete on public.options
  for each row execute function public.options_log();

-- ---------------------------------------------------------------------
--  Row Level Security
-- ---------------------------------------------------------------------
alter table public.profiles        enable row level security;
alter table public.options         enable row level security;
alter table public.orders          enable row level security;
alter table public.order_estimates enable row level security;
alter table public.activity_log    enable row level security;

-- Grundrechte: anon bekommt gar nichts, alles weitere regeln die Policies
revoke all on public.profiles, public.options, public.orders, public.order_estimates, public.activity_log from anon, authenticated;
grant select on public.profiles to authenticated;
grant select, insert, update, delete on public.options to authenticated;
grant select, insert, update, delete on public.orders to authenticated;
grant select, insert, update, delete on public.order_estimates to authenticated;
grant select on public.activity_log to authenticated;

drop policy if exists profiles_read on public.profiles;
create policy profiles_read on public.profiles for select to authenticated
  using ((id = auth.uid() and public.is_active()) or public.is_admin());
-- Profile werden nur von der Edge Function (service_role) geschrieben.

drop policy if exists options_read on public.options;
create policy options_read on public.options for select to authenticated using (public.is_active());
drop policy if exists options_admin on public.options;
create policy options_admin on public.options for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists orders_read on public.orders;
create policy orders_read on public.orders for select to authenticated
  using ((user_id = auth.uid() and public.is_active()) or public.is_admin());
drop policy if exists orders_insert on public.orders;
create policy orders_insert on public.orders for insert to authenticated
  with check (public.is_active() and (user_id = auth.uid() or public.is_admin()));
drop policy if exists orders_admin_update on public.orders;
create policy orders_admin_update on public.orders for update to authenticated
  using (public.is_admin()) with check (public.is_admin());
drop policy if exists orders_admin_delete on public.orders;
create policy orders_admin_delete on public.orders for delete to authenticated using (public.is_admin());

drop policy if exists estimates_admin on public.order_estimates;
create policy estimates_admin on public.order_estimates for all to authenticated
  using (public.is_admin()) with check (public.is_admin());

drop policy if exists log_admin_read on public.activity_log;
create policy log_admin_read on public.activity_log for select to authenticated using (public.is_admin());

-- ---------------------------------------------------------------------
--  Funktionen für den Browser (RPC)
-- ---------------------------------------------------------------------
-- Eigene Aktionen protokollieren (Anmelden, Abmelden, Download, Passwort ...)
create or replace function public.log_event(p_action text, p_target text default null, p_details jsonb default '{}'::jsonb)
returns void language plpgsql security definer set search_path = '' as $$
begin
  if not public.is_active() then raise exception 'Kein Zugriff.'; end if;
  if p_action not in ('login', 'logout', 'password.change', 'file.download', 'session.resume') then
    raise exception 'Unbekannte Aktion.';
  end if;
  if pg_column_size(p_details) > 2000 or char_length(coalesce(p_target, '')) > 200 then
    raise exception 'Zu viele Daten.';
  end if;
  if p_action = 'login' then
    update public.profiles set last_login = now() where id = auth.uid();
  end if;
  perform public.write_log(p_action, p_target, p_details);
end $$;

-- Fehlgeschlagene Anmeldung protokollieren (auch ohne Login möglich, gebremst)
create or replace function public.log_failed_login(p_username text)
returns void language plpgsql security definer set search_path = '' as $$
declare u text := left(lower(trim(coalesce(p_username, ''))), 40);
begin
  if (select count(*) from public.activity_log
       where action = 'login.failed' and at > now() - interval '1 minute') >= 30 then
    return;  -- Schutz gegen Überfluten des Protokolls
  end if;
  insert into public.activity_log (actor_id, actor_name, action, target)
  values (null, 'anonym', 'login.failed', u);
end $$;

-- Kunde storniert eigene Bestellung, solange sie noch "neu" ist
create or replace function public.cancel_order(p_id uuid)
returns void language plpgsql security definer set search_path = '' as $$
declare o public.orders;
begin
  if not public.is_active() then raise exception 'Kein Zugriff.'; end if;
  select * into o from public.orders where id = p_id and user_id = auth.uid();
  if not found then raise exception 'Bestellung nicht gefunden.'; end if;
  if o.status <> 'neu' then raise exception 'Nur neue Bestellungen können storniert werden.'; end if;
  perform set_config('app.cancel_order', p_id::text, true);  -- gilt nur in dieser Transaktion
  update public.orders set status = 'storniert' where id = p_id;
  perform set_config('app.cancel_order', '', true);
end $$;

-- Sitzungen eines Benutzers beenden (nur Edge Function / service_role)
create or replace function public.admin_revoke_sessions(p_user uuid)
returns int language plpgsql security definer set search_path = '' as $$
declare n int;
begin
  delete from auth.sessions where user_id = p_user;
  get diagnostics n = row_count;
  return n;
end $$;

-- Ersten Chef festlegen (nur im SQL Editor ausführbar)
create or replace function public.bootstrap_admin(p_email text, p_username text)
returns text language plpgsql security definer set search_path = '' as $$
declare uid uuid;
begin
  select id into uid from auth.users where lower(email) = lower(p_email);
  if uid is null then raise exception 'Kein Benutzer mit E-Mail % gefunden. Zuerst unter Authentication → Users anlegen.', p_email; end if;
  insert into public.profiles (id, username, role) values (uid, lower(p_username), 'admin')
  on conflict (id) do update set role = 'admin', locked = false, username = excluded.username;
  insert into public.activity_log (actor_name, action, target) values ('System', 'user.bootstrap_admin', lower(p_username));
  return 'Chef-Zugang "' || lower(p_username) || '" ist eingerichtet.';
end $$;

-- Rechte auf Funktionen: standardmäßig niemand, dann gezielt freigeben
revoke execute on all functions in schema public from public, anon, authenticated;
grant execute on function public.is_active(), public.is_admin(), public.berlin_today() to authenticated;
grant execute on function public.log_event(text, text, jsonb) to authenticated;
grant execute on function public.cancel_order(uuid) to authenticated;
grant execute on function public.log_failed_login(text) to anon, authenticated;
grant execute on function public.admin_revoke_sessions(uuid) to service_role;
-- Funktionen, die nur intern von Policies/Triggern genutzt werden, laufen als Owner
-- (security definer) und brauchen kein execute-Recht für die Rollen – außer session_alive,
-- das in is_active verwendet wird (ebenfalls security definer, daher ok).

-- ---------------------------------------------------------------------
--  Datei-Speicher (Storage): privater Bucket "models"
-- ---------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit)
values ('models', 'models', false, 62914560)  -- 60 MB
on conflict (id) do update set public = false, file_size_limit = 62914560;

drop policy if exists models_upload on storage.objects;
create policy models_upload on storage.objects for insert to authenticated
  with check (
    bucket_id = 'models' and public.is_active()
    and (storage.foldername(name))[1] = auth.uid()::text
    and array_length(storage.foldername(name), 1) = 1
    and lower(storage.extension(name)) in ('stl', 'obj')
  );
drop policy if exists models_read on storage.objects;
create policy models_read on storage.objects for select to authenticated
  using (bucket_id = 'models' and (public.is_admin()
         or ((storage.foldername(name))[1] = auth.uid()::text and public.is_active())));
-- Eigene, noch keiner Bestellung zugeordnete Datei wieder entfernen (z. B. Abbruch)
drop policy if exists models_delete on storage.objects;
create policy models_delete on storage.objects for delete to authenticated
  using (bucket_id = 'models' and (public.is_admin()
         or ((storage.foldername(name))[1] = auth.uid()::text and public.is_active()
             and not exists (select 1 from public.orders o where o.file_path = name))));

-- ---------------------------------------------------------------------
--  Live-Aktualisierung (Realtime): alle sehen Änderungen sofort
-- ---------------------------------------------------------------------
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'orders') then
    alter publication supabase_realtime add table public.orders;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'activity_log') then
    alter publication supabase_realtime add table public.activity_log;
  end if;
exception when undefined_object then null;
end $$;

-- ---------------------------------------------------------------------
--  Startwerte (nur wenn noch leer)
-- ---------------------------------------------------------------------
insert into public.options (kind, name, density, flow, sort) values
  ('material', 'PLA', 1.24, 8.0, 1),
  ('material', 'PETG', 1.27, 6.5, 2)
on conflict do nothing;
insert into public.options (kind, name, sort) values ('location', 'Germering', 1)
on conflict do nothing;
