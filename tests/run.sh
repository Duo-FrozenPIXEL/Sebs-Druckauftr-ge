#!/usr/bin/env bash
# Testet die Zugriffsregeln (RLS) aus supabase/setup.sql gegen ein lokales PostgreSQL.
# Voraussetzung: PostgreSQL läuft, erreichbar über PGHOST/PGPORT (Standard: /tmp/pg, 5499), Benutzer postgres.
set -e
cd "$(dirname "$0")"
P="psql -h ${PGHOST:-/tmp/pg} -p ${PGPORT:-5499} -U postgres -v ON_ERROR_STOP=1 -q"
$P -c "drop database if exists t" -c "create database t" 2>/dev/null
$P -d t -f supabase_stub.sql 2>&1 | grep -v -e NOTICE -e WARNING -e HINT || true
$P -d t -f ../supabase/setup.sql 2>&1 | grep -v NOTICE || true
python3 rls_test.py
