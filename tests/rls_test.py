import subprocess, json, sys, os
DB = ["psql","-h",os.environ.get("PGHOST","/tmp/pg"),"-p",os.environ.get("PGPORT","5499"),"-U","postgres","-d","t","-v","ON_ERROR_STOP=1","-qtA"]
def q(sql, role=None, uid=None, sid=None):
    pre = "begin;"
    if role:
        claims = {"sub": uid or "", "role": role}
        if sid: claims["session_id"] = sid
        pre += f"set local role {role}; select set_config('request.jwt.claims', '{json.dumps(claims)}', true);"
    r = subprocess.run(DB, input=pre + "\n" + sql + "\n;commit;", capture_output=True, text=True)
    out = [l for l in r.stdout.strip().split("\n") if l and l != "" and not l.startswith("{")]
    return r.returncode == 0, (out[-1] if out else ""), r.stderr.strip()
fails = 0
def check(name, cond, info=""):
    global fails
    print(("OK   " if cond else "FAIL ") + name + ("" if cond else "  -> " + str(info)))
    fails += 0 if cond else 1
def ok(sql, **kw): return q(sql, **kw)
# --- Setup: Benutzer
setup = """
insert into auth.users (id,email) values
 ('00000000-0000-0000-0000-00000000000a','chef@x'),('00000000-0000-0000-0000-00000000000b','anna@x'),
 ('00000000-0000-0000-0000-00000000000c','max@x'),('00000000-0000-0000-0000-00000000000d','fremd@x');
insert into auth.sessions (id,user_id) values
 ('10000000-0000-0000-0000-00000000000a','00000000-0000-0000-0000-00000000000a'),
 ('10000000-0000-0000-0000-00000000000b','00000000-0000-0000-0000-00000000000b'),
 ('10000000-0000-0000-0000-00000000000c','00000000-0000-0000-0000-00000000000c'),
 ('10000000-0000-0000-0000-00000000000d','00000000-0000-0000-0000-00000000000d');
select public.bootstrap_admin('chef@x','Chef');
insert into public.profiles (id,username) values ('00000000-0000-0000-0000-00000000000b','anna'),('00000000-0000-0000-0000-00000000000c','max');
"""
r = q(setup); check("Setup + bootstrap_admin", r[0], r[2])
A=dict(role="authenticated", uid="00000000-0000-0000-0000-00000000000a", sid="10000000-0000-0000-0000-00000000000a")
B=dict(role="authenticated", uid="00000000-0000-0000-0000-00000000000b", sid="10000000-0000-0000-0000-00000000000b")
C=dict(role="authenticated", uid="00000000-0000-0000-0000-00000000000c", sid="10000000-0000-0000-0000-00000000000c")
D=dict(role="authenticated", uid="00000000-0000-0000-0000-00000000000d", sid="10000000-0000-0000-0000-00000000000d")
ANON=dict(role="anon")
bid="00000000-0000-0000-0000-00000000000b"; cid="00000000-0000-0000-0000-00000000000c"
fut="(public.berlin_today()+10)"
def ins(who, path, user=None, mat="PLA", date=fut, status="neu", extra=""):
    u = f"'{user}'" if user else "auth.uid()"
    return q(f"insert into public.orders (user_id,file_path,file_name,material,location,date,status) values ({u},'{path}','x.stl','{mat}','Germering',{date},'{status}') returning user_id||'|'||status;", **who)

# Gast
r=q("select count(*) from public.orders;", **ANON); check("Gast: keine Bestellungen lesbar", not r[0], r)
r=q("select count(*) from public.profiles;", **ANON); check("Gast: keine Profile lesbar", not r[0], r)
r=q("select public.log_failed_login('Anna');", **ANON); check("Gast: Fehl-Login wird protokolliert", r[0], r[2])
r=q("select public.log_event('login');", **ANON); check("Gast: log_event verboten", not r[0], r)
# Konto ohne Profil (z. B. per Signup)
r=q("select count(*) from public.orders;", **D); check("Ohne Profil: liest 0 Bestellungen", r[0] and r[1]=="0", r)
r=ins(D, D["uid"]+"/a.stl"); check("Ohne Profil: kann nicht bestellen", not r[0], r)
# Kunde anna
r=ins(B, bid+"/a.stl"); check("Kunde: eigene Bestellung", r[0] and r[1]==bid+"|neu", r)
r=ins(B, bid+"/b.stl", user=cid, status="fertig"); check("Kunde: user_id/status werden erzwungen", r[0] and r[1]==bid+"|neu", r)
r=ins(B, cid+"/c.stl"); check("Kunde: fremder Dateipfad abgelehnt", not r[0], r)
r=ins(B, bid+"/sub/c.stl"); check("Kunde: Unterordner abgelehnt", not r[0], r)
r=ins(B, bid+"/c.exe"); check("Kunde: falsche Endung abgelehnt", not r[0], r)
r=ins(B, bid+"/d.stl", date="public.berlin_today()+1"); check("Kunde: zu frühes Datum abgelehnt", not r[0], r)
r=ins(B, bid+"/e.stl", mat="Gold"); check("Kunde: ungültiges Material abgelehnt", not r[0], r)
r=ins(C, cid+"/m.stl"); check("Kunde max: eigene Bestellung", r[0], r)
r=q("select count(*) from public.orders;", **B); check("Kunde sieht nur eigene (2)", r[1]=="2", r)
r=q("update public.orders set status='fertig' returning id;", **B); check("Kunde: kann nicht ändern", not r[0] or r[1]=="", r)
r=q("delete from public.orders returning id;", **B); check("Kunde: kann nicht löschen", r[0] and r[1]=="", r)
r=q("select count(*) from public.activity_log;", **B); check("Kunde: Protokoll unsichtbar (0)", r[1]=="0", r)
r=q("insert into public.order_estimates (order_id,duration_min,filament_g,filament_base_g,size,fits) select id,1,1,1,'{1,1,1}',true from public.orders limit 1;", **B); check("Kunde: keine Schätzung schreibbar", not r[0], r)
r=q("update public.profiles set role='admin' where id=auth.uid() returning id;", **B); check("Kunde: kann sich nicht zum Chef machen", not r[0] or r[1]=="", r)
r=q("select count(*) from public.profiles;", **B); check("Kunde sieht nur eigenes Profil", r[1]=="1", r)
r=q("select public.log_event('login');", **B); check("Kunde: log_event login", r[0], r[2])
r=q("select public.log_event('order.delete');", **B); check("Kunde: unerlaubte Log-Aktion abgelehnt", not r[0], r)
r=q("select public.write_log('fake','x','{}');", **B); check("Kunde: write_log direkt verboten", not r[0], r)
r=q(f"select public.admin_revoke_sessions('{cid}');", **B); check("Kunde: admin_revoke_sessions verboten", not r[0], r)
r=q("select public.bootstrap_admin('anna@x','anna');", **B); check("Kunde: bootstrap_admin verboten", not r[0], r)
r=q("insert into public.options (kind,name,density,flow) values ('material','Gold',1,1);", **B); check("Kunde: Einstellungen nicht änderbar", not r[0], r)
# Stornieren
r=q(f"select public.cancel_order((select id from public.orders where user_id='{bid}' and file_path like '%/a.stl'));", **B); check("Kunde: eigene neue Bestellung stornieren", r[0], r[2])
r=q(f"select public.cancel_order((select id from public.orders where user_id='{cid}'));", **B); check("Kunde: fremde Bestellung nicht stornierbar", not r[0], r)
r=q("select status from public.orders where file_path like '%/a.stl';"); check("Status ist storniert", r[1]=="storniert", r)
# Chef
r=q("select count(*) from public.orders;", **A); check("Chef sieht alle (3)", r[1]=="3", r)
r=q(f"update public.orders set status='im_druck', admin_note='läuft', user_id='{cid}' where file_path like '%/b.stl' returning user_id||'|'||status;", **A); check("Chef: Status ändern, Besitzer bleibt", r[0] and r[1]==bid+"|im_druck", r)
r=q("insert into public.order_estimates (order_id,duration_min,filament_g,filament_base_g,size,fits) select id,90,12,10,'{1,2,3}',true from public.orders limit 1 returning order_id;", **A); check("Chef: Schätzung speichern", r[0], r[2])
r=q("insert into public.options (kind,name,density,flow) values ('material','ASA',1.07,6);", **A); check("Chef: Material anlegen", r[0], r[2])
r=q("delete from public.orders where file_path like '%/m.stl' returning id;", **A); check("Chef: Bestellung löschen", r[0] and r[1]!="", r)
r=q("select string_agg(action||':'||actor_name, ',' order by id) from public.activity_log;", **A)
check("Protokoll enthält alle Aktionen", all(x in r[1] for x in ["login.failed:anonym","order.create:anna","order.create:max","order.update:anna","order.update:chef","settings.insert:chef","order.delete:chef","login:anna"]), r[1])
print("     Protokoll:", r[1])
# Protokoll unveränderlich (sogar als Owner)
r=q("update public.activity_log set action='x';"); check("Protokoll: Update verboten (auch Owner)", not r[0], r)
r=q("delete from public.activity_log;"); check("Protokoll: Delete verboten (auch Owner)", not r[0], r)
r=q("truncate public.activity_log;"); check("Protokoll: Truncate verboten", not r[0], r)
# Storage
def up(who, name): return q(f"insert into storage.objects (bucket_id,name) values ('models','{name}') returning name;", **who)
r=up(B, bid+"/a.stl"); check("Storage: eigener Upload", r[0], r[2])
r=up(B, bid+"/x.STL"); check("Storage: .STL groß ok", r[0], r[2])
r=up(B, cid+"/z.stl"); check("Storage: fremder Ordner abgelehnt", not r[0], r)
r=up(B, bid+"/z.exe"); check("Storage: .exe abgelehnt", not r[0], r)
r=up(B, bid+"/s/z.stl"); check("Storage: Unterordner abgelehnt", not r[0], r)
r=up(C, cid+"/m.stl"); check("Storage: max Upload", r[0], r[2])
r=q("select count(*) from storage.objects;", **B); check("Storage: Kunde sieht nur eigene (2)", r[1]=="2", r)
r=q("select count(*) from storage.objects;", **A); check("Storage: Chef sieht alle (3)", r[1]=="3", r)
r=q(f"delete from storage.objects where name='{bid}/a.stl' returning name;", **B); check("Storage: Datei einer Bestellung nicht löschbar", r[0] and r[1]=="", r)
r=q(f"delete from storage.objects where name='{bid}/x.STL' returning name;", **B); check("Storage: verwaiste eigene Datei löschbar", r[1]!="", r)
# Sperren / Sitzung
q(f"update public.profiles set locked=true where id='{cid}';")
r=q("select count(*) from public.orders;", **C); check("Gesperrt: sieht nichts", r[1]=="0", r)
r=up(C, cid+"/n.stl"); check("Gesperrt: kein Upload", not r[0], r)
q(f"update public.profiles set locked=false where id='{cid}';")
q(f"select public.admin_revoke_sessions('{cid}');")
r=q("select public.is_active();", **C); check("Abgemeldet: Sitzung ungültig", r[1]=="f", r)
r=q("select count(*) from storage.objects;", **C); check("Abgemeldet: keine Dateien", r[1]=="0", r)
r=q("select public.is_admin();", **B); check("Kunde ist kein Admin", r[1]=="f", r)
r=q("select public.is_admin();", **A); check("Chef ist Admin", r[1]=="t", r)
print("\nFEHLER:", fails); sys.exit(1 if fails else 0)
