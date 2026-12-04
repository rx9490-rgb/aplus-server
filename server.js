/**
 * ╔══════════════════════════════════════════════════════════╗
 * ║   A+ Medical Platform — Ultra Server v5.0               ║
 * ║   بث مباشر حقيقي · لا ينام · صفر أعطال                 ║
 * ╚══════════════════════════════════════════════════════════╝
 * يعمل على: Render · Railway · Fly.io · Glitch · VPS
 */

import express from "express";
import cors from "cors";
import compression from "compression";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import pg from "pg";
import { randomBytes, randomInt, scryptSync, timingSafeEqual, createHmac } from "node:crypto";
import https from "node:https";
import nodemailer from "nodemailer";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ══════════════════════════════════════════════
// 1. قاعدة البيانات — Connection Pool محسّن
// ══════════════════════════════════════════════

// sleep أولاً قبل أي استخدام
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.DATABASE_URL?.includes("localhost") ? false : { rejectUnauthorized: false },
  max: 20,                    // حتى 20 اتصال موازي
  idleTimeoutMillis: 60000,   // يُغلق الاتصال الخامل بعد دقيقة
  connectionTimeoutMillis: 8000,
  allowExitOnIdle: false,
});
let shuttingDown = false;
let shutdownStarted = false;
let watchdogTimer = null;
let cleanupTimer = null;
let antiSleepTimer = null;

pool.on("error", (err) => {
  console.error("❌ خطأ في pool قاعدة البيانات:", err.message);
  void recordApplicationError({
    category: "database",
    message: err?.message || "database pool error",
    stack: err?.stack || "",
    source: "server",
    path: "/api/healthz",
    statusCode: 503,
  });
});

// DB wrapper مع retry تلقائي — إغلاق الاتصال مرة واحدة فقط
const db = {
  async query(text, params, retries = 3) {
    if (shuttingDown) throw new Error("server_shutting_down");
    let lastError;
    for (let i = 0; i < retries && !shuttingDown; i++) {
      let client = null;
      try {
        client = await pool.connect();
        const result = await client.query(text, params);
        client.release();
        return result;
      } catch (e) {
        if (client) client.release(true);
        lastError = e;
        if (i < retries - 1) await sleep(300 * (i + 1));
      }
    }
    throw lastError || new Error("server_shutting_down");
  }
};

async function withDbTransaction(work) {
  if (shuttingDown) throw new Error("server_shutting_down");
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try { await client.query("ROLLBACK"); } catch {}
    throw error;
  } finally {
    client.release();
  }
}

// يبدأ HTTP فوراً، وتنتظر طلبات الدخول جاهزية قاعدة البيانات
let dbReady = false;
let dbInitError = null;
let dbInitPromise = Promise.resolve();

// ══════════════════════════════════════════════
// 2. إنشاء الجداول تلقائياً مع أعمدة جديدة
// ══════════════════════════════════════════════
async function initDB() {
  await db.query(`
    CREATE TABLE IF NOT EXISTS users (
      email             TEXT PRIMARY KEY,
      full_name         TEXT DEFAULT '',
      password_hash     TEXT NOT NULL,
      is_admin          BOOLEAN DEFAULT FALSE,
      is_super_admin    BOOLEAN DEFAULT FALSE,
      is_moderator      BOOLEAN DEFAULT FALSE,
      staff_role        TEXT DEFAULT '',
      permissions       JSONB DEFAULT '{}',
      premium_expiry    BIGINT DEFAULT 0,
      trial_counters    JSONB DEFAULT '{}',
      points            INTEGER DEFAULT 0,
      badges            JSONB DEFAULT '[]',
      usage_count       INTEGER DEFAULT 0,
      rank              TEXT DEFAULT 'طالب ⭐',
      banned            BOOLEAN DEFAULT FALSE,
      activation_code   TEXT,
      employee_code     TEXT,
      device_fingerprint TEXT,
      deleted_at        BIGINT,
      created_at        BIGINT DEFAULT 0,
      last_seen         BIGINT DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token       TEXT PRIMARY KEY,
      user_id     TEXT NOT NULL,
      created_at  BIGINT NOT NULL,
      last_used   BIGINT DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS codes (
      id            TEXT PRIMARY KEY,
      code          TEXT UNIQUE NOT NULL,
      type          TEXT DEFAULT 'premium',
      duration_days INTEGER DEFAULT 30,
      max_uses      INTEGER DEFAULT 1,
      used_count    INTEGER DEFAULT 0,
      used_by       JSONB DEFAULT '[]',
      active        BOOLEAN DEFAULT TRUE,
      created_at    BIGINT,
      expires_at    BIGINT,
      label         TEXT
    );
    CREATE TABLE IF NOT EXISTS ads (
      ad_id        TEXT PRIMARY KEY,
      title        TEXT,
      ad_text      TEXT,
      type         TEXT DEFAULT 'text',
      image_data   TEXT,
      video_url    TEXT,
      link         TEXT,
      active       BOOLEAN DEFAULT TRUE,
      start_delay  INTEGER DEFAULT 180,
      interval_sec INTEGER DEFAULT 600,
      auto_dismiss INTEGER,
      start_time   TEXT,
      end_time     TEXT,
      created_at   BIGINT
    );
    CREATE TABLE IF NOT EXISTS feedback (
      feedback_id  TEXT PRIMARY KEY,
      user_email   TEXT,
      user_name    TEXT,
      message      TEXT,
      type         TEXT DEFAULT 'general',
      rating       INTEGER,
      created_at   BIGINT,
      read         BOOLEAN DEFAULT FALSE
    );
    CREATE TABLE IF NOT EXISTS settings (
      key   TEXT PRIMARY KEY,
      value JSONB
    );
    CREATE TABLE IF NOT EXISTS salla_order_activations (
      order_id       TEXT NOT NULL,
      product_key    TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      product_type   TEXT NOT NULL DEFAULT 'premium',
      tutor_id       TEXT,
      plan           TEXT,
      lessons        INTEGER DEFAULT 0,
      amount         NUMERIC(10,2) DEFAULT 0,
      status         TEXT NOT NULL DEFAULT 'pending',
      activation_code TEXT,
      created_at     BIGINT NOT NULL,
      activated_at   BIGINT DEFAULT 0,
      PRIMARY KEY (order_id, product_key)
    );
    CREATE TABLE IF NOT EXISTS user_settings (
      user_email  TEXT PRIMARY KEY,
      settings    JSONB DEFAULT '{}',
      updated_at  BIGINT DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS notifications (
      id         TEXT PRIMARY KEY,
      user_email TEXT,
      message    TEXT,
      type       TEXT DEFAULT 'info',
      action_url TEXT DEFAULT '',
      read       BOOLEAN DEFAULT FALSE,
      created_at BIGINT
    );
    CREATE TABLE IF NOT EXISTS academic_archive (
      id         TEXT PRIMARY KEY,
      user_email TEXT NOT NULL,
      item_type  TEXT NOT NULL,
      title      TEXT NOT NULL DEFAULT '',
      content    TEXT NOT NULL DEFAULT '',
      rendered_html TEXT NOT NULL DEFAULT '',
      metadata   JSONB NOT NULL DEFAULT '{}',
      created_at BIGINT NOT NULL,
      deleted_at BIGINT
    );
    CREATE INDEX IF NOT EXISTS academic_archive_user_created_idx
      ON academic_archive(user_email, created_at DESC);
    CREATE TABLE IF NOT EXISTS password_reset_tokens (
      token      TEXT PRIMARY KEY,
      email      TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      used       BOOLEAN DEFAULT FALSE,
      created_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS email_verification_tokens (
      token      TEXT PRIMARY KEY,
      email      TEXT NOT NULL,
      expires_at BIGINT NOT NULL,
      used       BOOLEAN DEFAULT FALSE,
      created_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS private_tutors (
      id             TEXT PRIMARY KEY,
      name           TEXT NOT NULL,
      bio            TEXT DEFAULT '',
      subject        TEXT DEFAULT '',
      zoom_url       TEXT DEFAULT '',
      whatsapp       TEXT DEFAULT '',
      experience     TEXT DEFAULT '',
      verification_status TEXT DEFAULT 'approved',
      application_id TEXT DEFAULT '',
      approved_at    BIGINT DEFAULT 0,
      image_url      TEXT DEFAULT '',
      video_url      TEXT DEFAULT '',
      lesson_price   NUMERIC(10,2) DEFAULT 0,
      monthly_price  NUMERIC(10,2) DEFAULT 0,
      daily_salla_url TEXT DEFAULT '',
      monthly_salla_url TEXT DEFAULT '',
      package_salla_url TEXT DEFAULT '',
      package_lessons INTEGER DEFAULT 10,
      salla_url      TEXT DEFAULT '',
      free_access    BOOLEAN DEFAULT FALSE,
      active         BOOLEAN DEFAULT TRUE,
      created_at     BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS private_tutor_codes (
      id             TEXT PRIMARY KEY,
      tutor_id       TEXT NOT NULL REFERENCES private_tutors(id) ON DELETE CASCADE,
      code           TEXT UNIQUE NOT NULL,
      student_email  TEXT,
      plan           TEXT DEFAULT 'month',
      lessons_remaining INTEGER DEFAULT 0,
      status         TEXT DEFAULT 'available',
      expires_at     BIGINT,
      activated_at   BIGINT,
      created_at     BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS private_tutor_bookings (
      id             TEXT PRIMARY KEY,
      tutor_id       TEXT NOT NULL REFERENCES private_tutors(id) ON DELETE CASCADE,
      student_email  TEXT NOT NULL,
      day_of_week    TEXT NOT NULL,
      time_text      TEXT NOT NULL,
      requested_date TEXT DEFAULT '',
      requested_time TEXT DEFAULT '',
      proposed_date  TEXT DEFAULT '',
      proposed_time  TEXT DEFAULT '',
      response_note  TEXT DEFAULT '',
      zoom_url       TEXT DEFAULT '',
      responded_at   BIGINT DEFAULT 0,
      notes          TEXT DEFAULT '',
      status         TEXT DEFAULT 'pending',
      created_at     BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS private_tutor_group_slots (
      id TEXT PRIMARY KEY,
      tutor_id TEXT NOT NULL REFERENCES private_tutors(id) ON DELETE CASCADE,
      session_date TEXT NOT NULL,
      start_time TEXT NOT NULL,
      duration_minutes INTEGER NOT NULL DEFAULT 60,
      capacity INTEGER NOT NULL DEFAULT 5,
      status TEXT NOT NULL DEFAULT 'open',
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS private_tutor_group_slots_unique_time
      ON private_tutor_group_slots(tutor_id,session_date,start_time) WHERE status='open';
    CREATE TABLE IF NOT EXISTS private_tutor_group_bookings (
      id TEXT PRIMARY KEY,
      slot_id TEXT NOT NULL REFERENCES private_tutor_group_slots(id) ON DELETE CASCADE,
      tutor_id TEXT NOT NULL REFERENCES private_tutors(id) ON DELETE CASCADE,
      student_email TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'confirmed',
      created_at BIGINT NOT NULL,
      UNIQUE(slot_id,student_email)
    );
    CREATE INDEX IF NOT EXISTS private_tutor_group_bookings_slot_status_idx
      ON private_tutor_group_bookings(slot_id,status);
    CREATE TABLE IF NOT EXISTS private_tutor_likes (
      tutor_id       TEXT NOT NULL REFERENCES private_tutors(id) ON DELETE CASCADE,
      student_email  TEXT NOT NULL,
      created_at     BIGINT NOT NULL,
      PRIMARY KEY (tutor_id, student_email)
    );
    CREATE TABLE IF NOT EXISTS private_tutor_ratings (
      id             TEXT PRIMARY KEY,
      tutor_id       TEXT NOT NULL REFERENCES private_tutors(id) ON DELETE CASCADE,
      booking_id     TEXT NOT NULL UNIQUE REFERENCES private_tutor_bookings(id) ON DELETE CASCADE,
      student_email  TEXT NOT NULL,
      rating         INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
      review          TEXT DEFAULT '',
      created_at      BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS private_tutor_payments (
      id                TEXT PRIMARY KEY,
      transaction_no    TEXT UNIQUE NOT NULL,
      order_number      TEXT UNIQUE NOT NULL,
      tutor_id          TEXT NOT NULL REFERENCES private_tutors(id) ON DELETE CASCADE,
      student_email     TEXT NOT NULL,
      plan              TEXT NOT NULL CHECK (plan IN ('lesson','month')),
      amount            NUMERIC(10,2) NOT NULL,
      status            TEXT DEFAULT 'pending',
      lessons_remaining INTEGER DEFAULT 0,
      expires_at        BIGINT DEFAULT 0,
      paid_at           BIGINT DEFAULT 0,
      created_at        BIGINT NOT NULL
    );
    ALTER TABLE private_tutor_payments
      ADD COLUMN IF NOT EXISTS tap_charge_id TEXT DEFAULT '';
    CREATE TABLE IF NOT EXISTS fatora_subscription_payments (
      order_id                 TEXT PRIMARY KEY,
      user_email               TEXT NOT NULL,
      amount                   NUMERIC(10,2) NOT NULL,
      currency                 TEXT NOT NULL,
      status                   TEXT NOT NULL DEFAULT 'pending',
      provider_transaction_id  TEXT DEFAULT '',
      created_at               BIGINT NOT NULL,
      paid_at                  BIGINT DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS fatora_subscription_payments_user_created_idx
      ON fatora_subscription_payments(user_email, created_at DESC);
    CREATE TABLE IF NOT EXISTS tap_subscription_payments (
      order_id                 TEXT PRIMARY KEY,
      tap_charge_id            TEXT DEFAULT '',
      user_email               TEXT NOT NULL,
      amount                   NUMERIC(10,2) NOT NULL,
      currency                 TEXT NOT NULL,
      status                   TEXT NOT NULL DEFAULT 'pending',
      created_at               BIGINT NOT NULL,
      paid_at                  BIGINT DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS tap_subscription_payments_user_created_idx
      ON tap_subscription_payments(user_email, created_at DESC);
    CREATE TABLE IF NOT EXISTS business_expenses (
      id TEXT PRIMARY KEY,
      description TEXT NOT NULL,
      category TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
      currency TEXT NOT NULL,
      expense_date BIGINT NOT NULL,
      reference_no TEXT NOT NULL DEFAULT '',
      notes TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      voided_at BIGINT NOT NULL DEFAULT 0,
      voided_by TEXT NOT NULL DEFAULT '',
      void_reason TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS business_expenses_date_idx
      ON business_expenses(expense_date DESC);
    CREATE INDEX IF NOT EXISTS business_expenses_currency_date_idx
      ON business_expenses(currency, expense_date DESC);
    CREATE TABLE IF NOT EXISTS private_tutor_rooms (
      id TEXT PRIMARY KEY, tutor_id TEXT NOT NULL REFERENCES private_tutors(id) ON DELETE CASCADE,
      booking_id TEXT REFERENCES private_tutor_bookings(id) ON DELETE SET NULL,
      group_slot_id TEXT REFERENCES private_tutor_group_slots(id) ON DELETE SET NULL,
      student_email TEXT NOT NULL, tutor_email TEXT DEFAULT '', status TEXT DEFAULT 'waiting',
      started_at BIGINT, ended_at BIGINT, created_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS private_tutor_messages (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES private_tutor_rooms(id) ON DELETE CASCADE,
      sender_email TEXT NOT NULL, sender_role TEXT DEFAULT 'student', message TEXT NOT NULL, created_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS private_tutor_recordings (
      id TEXT PRIMARY KEY, room_id TEXT NOT NULL REFERENCES private_tutor_rooms(id) ON DELETE CASCADE,
      uploaded_by TEXT NOT NULL, recording_url TEXT NOT NULL, duration_sec INTEGER DEFAULT 0,
      mime_type TEXT DEFAULT 'video/webm', file_size BIGINT DEFAULT 0, file_path TEXT DEFAULT '',
      recording_data BYTEA, created_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS private_tutor_applications (
      id TEXT PRIMARY KEY, full_name TEXT NOT NULL, email TEXT NOT NULL, password_hash TEXT NOT NULL,
      whatsapp TEXT DEFAULT '', subject TEXT NOT NULL, bio TEXT DEFAULT '', experience TEXT DEFAULT '',
       certificate_path TEXT DEFAULT '', certificate_name TEXT DEFAULT '', certificate_mime TEXT DEFAULT '',
       certificate_data BYTEA,
      status TEXT DEFAULT 'pending', review_note TEXT DEFAULT '', tutor_id TEXT DEFAULT '',
      created_at BIGINT NOT NULL, reviewed_at BIGINT DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS private_tutor_profile_views (
      id TEXT PRIMARY KEY, tutor_id TEXT NOT NULL REFERENCES private_tutors(id) ON DELETE CASCADE,
      viewer_email TEXT DEFAULT '', created_at BIGINT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS private_tutor_profile_change_requests (
      id TEXT PRIMARY KEY,
      tutor_id TEXT NOT NULL REFERENCES private_tutors(id) ON DELETE CASCADE,
      requested_data JSONB NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      review_note TEXT DEFAULT '',
      reviewed_by TEXT DEFAULT '',
      created_at BIGINT NOT NULL,
      reviewed_at BIGINT DEFAULT 0
    );
    CREATE UNIQUE INDEX IF NOT EXISTS private_tutor_profile_change_pending_unique
      ON private_tutor_profile_change_requests(tutor_id) WHERE status='pending';
    CREATE TABLE IF NOT EXISTS community_messages (
      id TEXT PRIMARY KEY,
      author_email TEXT NOT NULL,
      author_name TEXT NOT NULL DEFAULT '',
      channel TEXT NOT NULL DEFAULT 'general',
      content TEXT NOT NULL,
      content_type TEXT NOT NULL DEFAULT 'message',
      reply_to TEXT,
      created_at BIGINT NOT NULL,
      deleted_at BIGINT DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS community_messages_channel_created_idx
      ON community_messages(channel, created_at DESC) WHERE deleted_at = 0;
    CREATE TABLE IF NOT EXISTS community_members (
      email TEXT PRIMARY KEY,
      display_name TEXT NOT NULL DEFAULT '',
      joined_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS community_members_joined_idx
      ON community_members(joined_at DESC);
    CREATE TABLE IF NOT EXISTS community_reports (
      id TEXT PRIMARY KEY,
      message_id TEXT NOT NULL,
      reporter_email TEXT NOT NULL,
      reason TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      created_at BIGINT NOT NULL,
      UNIQUE(message_id, reporter_email)
    );
    CREATE INDEX IF NOT EXISTS community_reports_status_created_idx
      ON community_reports(status, created_at DESC);
    CREATE TABLE IF NOT EXISTS community_blocks (
      id TEXT PRIMARY KEY,
      owner_email TEXT NOT NULL,
      blocked_email TEXT NOT NULL,
      display_name TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL,
      UNIQUE(owner_email, blocked_email)
    );
    CREATE TABLE IF NOT EXISTS community_direct_threads (
      id TEXT PRIMARY KEY,
      user_a TEXT NOT NULL,
      user_b TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      updated_at BIGINT NOT NULL,
      hidden_a BOOLEAN NOT NULL DEFAULT FALSE,
      hidden_b BOOLEAN NOT NULL DEFAULT FALSE,
      UNIQUE(user_a, user_b)
    );
    CREATE TABLE IF NOT EXISTS community_direct_messages (
      id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL REFERENCES community_direct_threads(id) ON DELETE CASCADE,
      sender_email TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      deleted_at BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS community_direct_messages_thread_created_idx
      ON community_direct_messages(thread_id, created_at DESC) WHERE deleted_at = 0;
    CREATE TABLE IF NOT EXISTS app_errors (
      id BIGSERIAL PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      error_number INTEGER NOT NULL,
      category TEXT NOT NULL DEFAULT 'unknown',
      message TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'server',
      user_email TEXT NOT NULL DEFAULT '',
      request_path TEXT NOT NULL DEFAULT '',
      http_method TEXT NOT NULL DEFAULT '',
      status_code INTEGER NOT NULL DEFAULT 0,
      stack TEXT NOT NULL DEFAULT '',
      created_at BIGINT NOT NULL,
      last_seen BIGINT NOT NULL,
      occurrences INTEGER NOT NULL DEFAULT 1,
      status TEXT NOT NULL DEFAULT 'open',
      resolution_note TEXT NOT NULL DEFAULT '',
      resolved_by TEXT NOT NULL DEFAULT '',
      resolved_at BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS app_errors_created_idx
      ON app_errors(created_at DESC);
    CREATE INDEX IF NOT EXISTS app_errors_code_created_idx
      ON app_errors(error_number, created_at DESC);
    CREATE INDEX IF NOT EXISTS app_errors_status_created_idx
      ON app_errors(status, created_at DESC);
    ALTER TABLE app_errors ADD COLUMN IF NOT EXISTS resolution_note TEXT NOT NULL DEFAULT '';
    ALTER TABLE app_errors ADD COLUMN IF NOT EXISTS resolved_by TEXT NOT NULL DEFAULT '';
    ALTER TABLE app_errors ADD COLUMN IF NOT EXISTS resolved_at BIGINT NOT NULL DEFAULT 0;
  `);

  await db.query(`
    CREATE TABLE IF NOT EXISTS admin_print_forms (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      assigned_email TEXT NOT NULL DEFAULT '',
      details TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      printed_at BIGINT NOT NULL DEFAULT 0,
      expires_at BIGINT NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'draft',
      reserved_by TEXT NOT NULL DEFAULT '',
      reserved_until BIGINT NOT NULL DEFAULT 0,
      used_at BIGINT NOT NULL DEFAULT 0,
      used_by TEXT NOT NULL DEFAULT '',
      used_path TEXT NOT NULL DEFAULT '',
      used_method TEXT NOT NULL DEFAULT '',
      document_type TEXT NOT NULL DEFAULT 'إجراء إداري',
      recipient TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      document_link TEXT NOT NULL DEFAULT '',
      attachment_name TEXT NOT NULL DEFAULT '',
      attachment_mime TEXT NOT NULL DEFAULT '',
      attachment_data TEXT NOT NULL DEFAULT '',
      attachment_size INTEGER NOT NULL DEFAULT 0,
      approved_at BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS admin_print_forms_status_created_idx
      ON admin_print_forms(status, created_at DESC);
    CREATE INDEX IF NOT EXISTS admin_print_forms_assigned_status_idx
      ON admin_print_forms(assigned_email, status, created_at DESC);
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS live_visitors (
      visitor_id TEXT PRIMARY KEY,
      page_id TEXT NOT NULL DEFAULT '',
      page_title TEXT NOT NULL DEFAULT '',
      source_host TEXT NOT NULL DEFAULT '',
      device_type TEXT NOT NULL DEFAULT '',
      browser TEXT NOT NULL DEFAULT '',
      country_code TEXT NOT NULL DEFAULT '',
      started_at BIGINT NOT NULL,
      last_seen BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS live_visitors_last_seen_idx
      ON live_visitors(last_seen DESC);
    CREATE TABLE IF NOT EXISTS visitor_activity (
      id BIGSERIAL PRIMARY KEY,
      visitor_id TEXT NOT NULL,
      event_type TEXT NOT NULL,
      page_id TEXT NOT NULL DEFAULT '',
      page_title TEXT NOT NULL DEFAULT '',
      source_host TEXT NOT NULL DEFAULT '',
      device_type TEXT NOT NULL DEFAULT '',
      browser TEXT NOT NULL DEFAULT '',
      country_code TEXT NOT NULL DEFAULT '',
      happened_at BIGINT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS visitor_activity_happened_idx
      ON visitor_activity(happened_at DESC);
    CREATE TABLE IF NOT EXISTS visitor_daily_stats (
      day DATE PRIMARY KEY,
      visits INTEGER NOT NULL DEFAULT 0,
      unique_sessions INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS visitor_daily_sessions (
      day DATE NOT NULL,
      visitor_id TEXT NOT NULL,
      PRIMARY KEY(day, visitor_id)
    );
    CREATE INDEX IF NOT EXISTS visitor_daily_sessions_day_idx
      ON visitor_daily_sessions(day);
    CREATE TABLE IF NOT EXISTS service_usage_events (
      id BIGSERIAL PRIMARY KEY,
      visitor_id TEXT NOT NULL,
      service_id TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK (event_type IN ('open','request','interaction')),
      happened_at BIGINT NOT NULL,
      page_id TEXT NOT NULL DEFAULT '',
      page_title TEXT NOT NULL DEFAULT '',
      source_host TEXT NOT NULL DEFAULT '',
      device_type TEXT NOT NULL DEFAULT '',
      browser TEXT NOT NULL DEFAULT '',
      country_code TEXT NOT NULL DEFAULT '',
      outcome TEXT NOT NULL DEFAULT '',
      duration_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS service_usage_events_time_idx
      ON service_usage_events(happened_at DESC);
    CREATE INDEX IF NOT EXISTS service_usage_events_service_time_idx
      ON service_usage_events(service_id,happened_at DESC);
    ALTER TABLE service_usage_events ADD COLUMN IF NOT EXISTS page_id TEXT NOT NULL DEFAULT '';
    ALTER TABLE service_usage_events ADD COLUMN IF NOT EXISTS page_title TEXT NOT NULL DEFAULT '';
    ALTER TABLE service_usage_events ADD COLUMN IF NOT EXISTS source_host TEXT NOT NULL DEFAULT '';
    ALTER TABLE service_usage_events ADD COLUMN IF NOT EXISTS device_type TEXT NOT NULL DEFAULT '';
    ALTER TABLE service_usage_events ADD COLUMN IF NOT EXISTS browser TEXT NOT NULL DEFAULT '';
    ALTER TABLE service_usage_events ADD COLUMN IF NOT EXISTS country_code TEXT NOT NULL DEFAULT '';
    ALTER TABLE service_usage_events ADD COLUMN IF NOT EXISTS outcome TEXT NOT NULL DEFAULT '';
    ALTER TABLE service_usage_events ADD COLUMN IF NOT EXISTS duration_ms INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE service_usage_events DROP CONSTRAINT IF EXISTS service_usage_events_event_type_check;
    ALTER TABLE service_usage_events ADD CONSTRAINT service_usage_events_event_type_check
      CHECK (event_type IN ('open','request','interaction'));
  `);
  await db.query(`
    ALTER TABLE admin_print_forms ADD COLUMN IF NOT EXISTS document_type TEXT NOT NULL DEFAULT 'إجراء إداري';
    ALTER TABLE admin_print_forms ADD COLUMN IF NOT EXISTS recipient TEXT NOT NULL DEFAULT '';
    ALTER TABLE admin_print_forms ADD COLUMN IF NOT EXISTS subject TEXT NOT NULL DEFAULT '';
    ALTER TABLE admin_print_forms ADD COLUMN IF NOT EXISTS document_link TEXT NOT NULL DEFAULT '';
    ALTER TABLE admin_print_forms ADD COLUMN IF NOT EXISTS attachment_name TEXT NOT NULL DEFAULT '';
    ALTER TABLE admin_print_forms ADD COLUMN IF NOT EXISTS attachment_mime TEXT NOT NULL DEFAULT '';
    ALTER TABLE admin_print_forms ADD COLUMN IF NOT EXISTS attachment_data TEXT NOT NULL DEFAULT '';
    ALTER TABLE admin_print_forms ADD COLUMN IF NOT EXISTS attachment_size INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE admin_print_forms ADD COLUMN IF NOT EXISTS approved_at BIGINT NOT NULL DEFAULT 0;
  `);
  await db.query(`
    CREATE TABLE IF NOT EXISTS moderator_messages (
      id TEXT PRIMARY KEY,
      sender_email TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
      recipient_email TEXT NOT NULL REFERENCES users(email) ON DELETE CASCADE,
      message TEXT NOT NULL DEFAULT '',
      attachment_name TEXT NOT NULL DEFAULT '',
      attachment_mime TEXT NOT NULL DEFAULT '',
      attachment_data TEXT NOT NULL DEFAULT '',
      attachment_size INTEGER NOT NULL DEFAULT 0,
      created_at BIGINT NOT NULL,
      read_at BIGINT NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS moderator_messages_thread_idx
      ON moderator_messages(sender_email, recipient_email, created_at);
    CREATE INDEX IF NOT EXISTS moderator_messages_unread_idx
      ON moderator_messages(recipient_email, read_at, created_at DESC);
  `);

  try {
    await db.query(
      `INSERT INTO community_members (email, display_name, joined_at)
       SELECT LOWER(TRIM(author_email)),
              COALESCE(MAX(NULLIF(TRIM(author_name), '')), 'عضو'),
              MIN(created_at)
       FROM community_messages
       WHERE TRIM(author_email) <> ''
       GROUP BY LOWER(TRIM(author_email))
       ON CONFLICT (email) DO NOTHING`
    );
  } catch (error) {
    console.warn("community member backfill skipped:", error?.message || error);
  }

  // أعمدة جديدة لم تكن موجودة — آمن للتشغيل أكثر من مرة
  const safeCols = [
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS created_at BIGINT DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen BIGINT DEFAULT 0`,
    `ALTER TABLE sessions ADD COLUMN IF NOT EXISTS last_used BIGINT DEFAULT 0`,
    `ALTER TABLE codes ADD COLUMN IF NOT EXISTS label TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS login_attempts INTEGER DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until BIGINT DEFAULT 0`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS email_confirmed_by_user BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS employee_code TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS device_fingerprint TEXT`,
    `ALTER TABLE users ADD COLUMN IF NOT EXISTS staff_role TEXT DEFAULT ''`,
    `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS action_url TEXT DEFAULT ''`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS tutor_email TEXT DEFAULT ''`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS zoom_url TEXT DEFAULT ''`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS whatsapp TEXT DEFAULT ''`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS experience TEXT DEFAULT ''`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS verification_status TEXT DEFAULT 'approved'`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS application_id TEXT DEFAULT ''`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS approved_at BIGINT DEFAULT 0`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS video_url TEXT DEFAULT ''`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS lesson_price NUMERIC(10,2) DEFAULT 0`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS monthly_price NUMERIC(10,2) DEFAULT 0`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS daily_salla_url TEXT DEFAULT ''`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS monthly_salla_url TEXT DEFAULT ''`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS package_salla_url TEXT DEFAULT ''`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS package_lessons INTEGER DEFAULT 10`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS salla_url TEXT DEFAULT ''`,
    `ALTER TABLE private_tutors ADD COLUMN IF NOT EXISTS free_access BOOLEAN DEFAULT FALSE`,
    `ALTER TABLE private_tutor_codes ADD COLUMN IF NOT EXISTS plan TEXT DEFAULT 'month'`,
    `ALTER TABLE private_tutor_codes ADD COLUMN IF NOT EXISTS lessons_remaining INTEGER DEFAULT 0`,
    `ALTER TABLE private_tutor_bookings ADD COLUMN IF NOT EXISTS requested_date TEXT DEFAULT ''`,
    `ALTER TABLE private_tutor_bookings ADD COLUMN IF NOT EXISTS requested_time TEXT DEFAULT ''`,
    `ALTER TABLE private_tutor_bookings ADD COLUMN IF NOT EXISTS proposed_date TEXT DEFAULT ''`,
    `ALTER TABLE private_tutor_bookings ADD COLUMN IF NOT EXISTS proposed_time TEXT DEFAULT ''`,
    `ALTER TABLE private_tutor_bookings ADD COLUMN IF NOT EXISTS response_note TEXT DEFAULT ''`,
    `ALTER TABLE private_tutor_bookings ADD COLUMN IF NOT EXISTS zoom_url TEXT DEFAULT ''`,
    `ALTER TABLE private_tutor_bookings ADD COLUMN IF NOT EXISTS responded_at BIGINT DEFAULT 0`,
    `ALTER TABLE private_tutor_rooms ADD COLUMN IF NOT EXISTS group_slot_id TEXT`,
    `ALTER TABLE private_tutor_recordings ADD COLUMN IF NOT EXISTS file_path TEXT DEFAULT ''`,
    `ALTER TABLE private_tutor_recordings ADD COLUMN IF NOT EXISTS recording_data BYTEA`,
    `ALTER TABLE private_tutor_applications ADD COLUMN IF NOT EXISTS certificate_data BYTEA`,
  ];
  for (const sql of safeCols) {
    try { await db.query(sql); } catch {}
  }
  await db.query("ALTER TABLE academic_archive ADD COLUMN IF NOT EXISTS deleted_at BIGINT");
  await db.query("ALTER TABLE academic_archive ADD COLUMN IF NOT EXISTS rendered_html TEXT NOT NULL DEFAULT ''");
  await db.query("ALTER TABLE community_blocks ADD COLUMN IF NOT EXISTS reason TEXT NOT NULL DEFAULT ''");
  await db.query(
    "CREATE INDEX IF NOT EXISTS academic_archive_user_deleted_created_idx " +
    "ON academic_archive(user_email, deleted_at, created_at DESC)"
  );
  try {
    await db.query("CREATE UNIQUE INDEX IF NOT EXISTS users_employee_code_unique ON users(employee_code) WHERE employee_code IS NOT NULL");
    await ensureEmployeeCodes();
  } catch (e) {
    console.warn("employee_code migration warning:", e.message);
  }

  // إنشاء حساب الأدمن من أسرار الخادم فقط — لا تضع بيانات الدخول في الكود
  const ADMIN_EMAIL = process.env.ADMIN_EMAIL || "";
  const ADMIN_PASS  = process.env.ADMIN_PASS  || "";
  if (ADMIN_EMAIL && ADMIN_PASS) {
    const ex = await db.query("SELECT email FROM users WHERE email=$1", [ADMIN_EMAIL]);
    if (!ex.rows.length) {
      await db.query(
        `INSERT INTO users (email, full_name, password_hash, is_admin, is_super_admin, is_moderator, created_at)
         VALUES ($1,$2,$3,TRUE,TRUE,TRUE,$4)`,
        [ADMIN_EMAIL, "المدير الرئيسي", hashPassword(ADMIN_PASS), Date.now()]
      );
      console.log("✅ حساب الأدمن أُنشئ");
    }
  } else {
    console.warn("⚠️ ADMIN_EMAIL و ADMIN_PASS غير مضبوطين — لن يُنشأ حساب أدمن تلقائياً");
  }
}

// ══════════════════════════════════════════════
// 3. مساعدات الأمان — مُحصَّنة
// ══════════════════════════════════════════════
// 🔒 يُقرأ من متغير بيئة (Render Secret) فقط
const ADMIN_KEY = process.env.ADMIN_KEY || "";

if (!ADMIN_KEY) {
  console.error("❌ ADMIN_KEY غير مضبوط — اضبطه في أسرار Render قبل التشغيل");
  if (process.env.NODE_ENV === "production") process.exit(1);
}

// مقارنة آمنة من الناحية الزمنية (تمنع timing attacks)
function safeKeyCompare(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  if (a.length !== b.length) return false;
  try {
    return timingSafeEqual(Buffer.from(a), Buffer.from(b));
  } catch { return false; }
}

function checkAdmin(req) {
  // لا تقبل مفاتيح الإدارة من query أو body لتجنب تسريبها في السجلات.
  const key = req.headers["x-admin-key"];
  return !!ADMIN_KEY && safeKeyCompare(String(key || ""), ADMIN_KEY);
}

// تحقق مزدوج: مفتاح المدير + جلسة صالحة لمستخدم مدير في DB
async function checkAdminStrict(req) {
  if (!checkAdmin(req)) return null;
  const token = req.headers["x-session-token"];
  if (!token) return null;
  const user = await getSessionUser(token);
  if (!user) return null;
  if (!user.is_admin && !user.isAdmin && !user.is_super_admin && !user.isSuperAdmin) return null;
  return user;
}

// مصادقة واجهات الإدارة تعتمد على الجلسة وأدوار قاعدة البيانات؛
// مفتاح البيئة لا يمنح وحده صلاحية عبر واجهات الويب.
function moderatorCanDelegate(actor, requested) {
  const allowed = sanitizePermissions(actor?.permissions);
  const grants = sanitizePermissions(requested);
  return Object.keys(grants).every((key) => allowed[key] === true);
}

function moderatorPermissionForRequest(req) {
  const path = String(req.path || req.originalUrl || "").split("?")[0];
  const method = String(req.method || "GET").toUpperCase();
  const body = req.body && typeof req.body === "object" ? req.body : {};
  if (path === "/api/auth/admin-create" && method === "POST") return "canManageModerators";
  if (/^\/api\/codes(?:\/|$)/.test(path)) return "canAddCodes";
  if (/^\/api\/ads(?:\/|$)/.test(path)) return "canManageAds";
  if (/^\/api\/feedback\/list$/.test(path) || /^\/api\/feedback\/[^/]+(?:\/read)?$/.test(path)) return "canViewFeedback";
  if (path === "/api/stats") return "canViewStats";
  if (/^\/api\/admin\/service-analytics(?:\/|$)/.test(path)) return "canViewStats";
  if (path === "/api/admin/reports") return ["canViewReports", "canViewStats"];
  if (path === "/api/admin/audit-log") return "canViewAuditLog";
  if (path === "/api/admin/finance/summary" && method === "GET") return ["canViewFinance", "canManageFinance"];
  if (path === "/api/admin/finance/expenses" && method === "POST") return "canManageFinance";
  if (/^\/api\/admin\/finance\/expenses\/[^/]+\/void$/.test(path) && method === "POST") return "canManageFinance";
  if (path === "/api/broadcast") return "canSendBroadcasts";
  if (path === "/api/subscriptions/list") return "canManageSubscriptions";
  if (/^\/api\/admin\/community\//.test(path)) return "canManageBans";
  if (/^\/api\/admin\/private-tutor(?:s|-)/.test(path)) return "canManageTutors";
  if (path === "/api/print-center/data" && method === "GET") {
    const type = String(req.query?.type || body.type || "").trim().toLowerCase();
    if (type === "invoices") return "canPrintInvoices";
    if (type === "subscriptions") return "canPrintSubscriptions";
    if (type === "users") return "canPrintUsers";
    if (type === "services") return "canPrintServices";
    return null;
  }
  if (path === "/api/settings") {
    if (method === "GET") return "canManageSettings";
    const keys = method === "POST" && typeof body.key === "string"
      ? [body.key]
      : Object.keys(body).filter((key) => key !== "adminKey");
    if (!keys.length) return null;
    const needed = new Set();
    for (const key of keys) {
      if (key === "servicesOrder" || key === "deletedServices") needed.add("canManageServices");
      else if (key === "svcSettings") needed.add("canManageServiceSettings");
      else if (key === "screenBanners") needed.add("canManageBanners");
      else if (key === "social_links" || key === "socialFooterText") needed.add("canManageSocial");
       else if (key === "sala_store_url" || key === "salla_product_id") needed.add("canManageStore");
      else if (key === "motivationalQuotes") needed.add("canManageQuotes");
      else if (/^(?:dict|dictionary)/i.test(key)) needed.add("canManageDictionary");
      else if (/api|key/i.test(key)) needed.add("canManageApi");
      else needed.add("canManageSettings");
    }
    return [...needed];
  }
  if (path === "/api/users/list" && method === "GET") {
    return ["canManageUsers", "canManageSubscriptions", "canManageModerators"];
  }
  if (/^\/api\/users\/[^/]+\/role$/.test(path)) return "canManageModerators";
  if (/^\/api\/users\/[^/]+\/premium$/.test(path)) return "canManageSubscriptions";
  if (/^\/api\/users\/[^/]+\/ban$/.test(path) || /^\/api\/users\/[^/]+\/unlock$/.test(path)) return "canManageUsers";
  if (/^\/api\/users\/[^/]+$/.test(path)) {
    const required = [];
    const roleEdit = ["isModerator", "isAdmin", "permissions", "employeeCode", "staffRole"].some((key) => Object.prototype.hasOwnProperty.call(body, key));
    if (roleEdit) required.push("canManageModerators");
    if (["premiumExpiry", "activationCode"].some((key) => Object.prototype.hasOwnProperty.call(body, key))) required.push("canManageSubscriptions");
    if (["banned", "password"].some((key) => Object.prototype.hasOwnProperty.call(body, key)) ||
      (["fullName", "emailVerified"].some((key) => Object.prototype.hasOwnProperty.call(body, key)) && !roleEdit)) required.push("canManageUsers");
    return required.length ? required : "canManageUsers";
  }
  if (/^\/api\/users\/[^/]+$/.test(path) && method === "DELETE") return "canManageUsers";
  return null;
}

async function isAdminRequest(req) {
  // واجهات الإدارة العامة تعتمد على جلسة صالحة وصلاحيات قاعدة البيانات فقط.
  // لا يكفي مفتاح ثابت/مكشوف من الواجهة لمنح صلاحيات إدارية.
  const token = req.headers["x-session-token"];
  if (!token) return false;
  const user = await getSessionUser(token);
  if (!user) return false;
  const email = String(user.email || "").trim().toLowerCase();
  const configuredAdminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const isAdmin = !!(
    user.is_admin || user.isAdmin ||
    user.is_super_admin || user.isSuperAdmin ||
    (configuredAdminEmail && email === configuredAdminEmail)
  );
  if (isAdmin) {
    req.adminActor = user;
    req.adminActorIsModerator = false;
    return true;
  }
  if (!user.is_moderator && !user.isModerator) return false;
  const permission = moderatorPermissionForRequest(req);
  const granted = sanitizePermissions(user.permissions);
  const allowed = Array.isArray(permission)
    ? permission.some((key) => granted[key] === true)
    : !!permission && granted[permission] === true;
  if (allowed) {
    req.adminActor = user;
    req.adminActorIsModerator = true;
  }
  return allowed;
}

// سجل الأخطاء وإجراءات المعالجة تتطلب جلسة مدير صالحة؛ لا تقبل مفتاح الإدارة وحده.
async function getMonitoringAdmin(req) {
  const authorization = String(req.headers.authorization || "");
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const token = String(req.headers["x-session-token"] || bearer || "");
  if (!token) return null;
  const user = await getSessionUser(token);
  if (!user || user.banned) return null;
  const email = String(user.email || "").trim().toLowerCase();
  const configuredAdminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  if (user.is_admin || user.is_super_admin || (configuredAdminEmail && email === configuredAdminEmail)) return user;
  return user.is_moderator && sanitizePermissions(user.permissions).canManageErrors === true ? user : null;
}

async function isManagerRequest(req) {
  const authorization = String(req.headers.authorization || "");
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const token = String(req.headers["x-session-token"] || bearer || "");
  if (!token) return false;
  const user = await getSessionUser(token);
  if (!user || user.banned) return false;
  const email = String(user.email || "").trim().toLowerCase();
  const configuredAdminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  return !!(
    user.is_admin || user.isAdmin ||
    user.is_super_admin || user.isSuperAdmin ||
    (configuredAdminEmail && email === configuredAdminEmail)
  );
}

async function getPrintFormActor(req, allowDashboardModerator = false) {
  const token = String(req.headers["x-session-token"] || "");
  const user = token ? await getSessionUser(token) : null;
  if (!user || user.banned) return null;
  const email = String(user.email || "").trim().toLowerCase();
  const configuredAdminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  const isManager = !!(
    user.is_admin || user.isAdmin ||
    user.is_super_admin || user.isSuperAdmin ||
    (configuredAdminEmail && email === configuredAdminEmail)
  );
  if (isManager) return { user, email, isManager: true, canUseStamp: true };
  const isModerator = !!(user.is_moderator || user.isModerator);
  const permissions = sanitizePermissions(user.permissions);
  if (isModerator && permissions.canUseStamp === true) {
    return { user, email, isManager: false, canUseStamp: true };
  }
  if (allowDashboardModerator && isModerator && permissions.canViewDashboard === true) {
    return { user, email, isManager: false, canUseStamp: false };
  }
  return null;
}

function isAdminManagementMutation(req) {
  const method = String(req.method || "GET").toUpperCase();
  if (!["POST", "PUT", "PATCH", "DELETE"].includes(method)) return false;
  const path = String(req.originalUrl || req.path || "").split("?")[0].replace(/\/+$/, "");
  if (/^\/api\/admin\//.test(path)) return !/^\/api\/admin\/print-forms(?:\/|$)/.test(path);
  if (path === "/api/auth/admin-create") return true;
  if (path === "/api/broadcast") return true;
  if (path === "/api/settings") return true;
  if (path === "/api/ads" || /^\/api\/ads\/[^/]+$/.test(path)) return true;
  if (path === "/api/codes/generate" || /^\/api\/codes\/[^/]+$/.test(path)) return true;
  if (/^\/api\/feedback\/[^/]+(?:\/read)?$/.test(path)) return true;
  if (/^\/api\/users\/[^/]+(?:\/(?:ban|unlock|role|premium))?$/.test(path) &&
      !/^\/api\/users\/(?:study-reward|game-reward)$/.test(path)) return true;
  return false;
}

// حماية استخدام الذكاء الاصطناعي — لا تسمح لأي شخص باستنزاف مفتاح OpenRouter
// من خلال استدعاء /api/openrouter مباشرة خارج الواجهة.
const aiUsage = new Map();
const AI_PER_MINUTE_LIMIT = Math.max(1, Number(process.env.AI_REQUESTS_PER_MINUTE || 8));
const AI_PER_DAY_LIMIT = Math.max(AI_PER_MINUTE_LIMIT, Number(process.env.AI_REQUESTS_PER_DAY || 30));
// سقف موحّد للإجابات الطويلة عالية الدقة — يمكن تخفيضه من متغير البيئة عند الحاجة.
const AI_MAX_TOKENS_PER_REQUEST = Math.max(1000, Number(process.env.AI_MAX_TOKENS_PER_REQUEST || 12000));
const AI_MAX_TOKENS_PER_DAY = Math.max(
  AI_MAX_TOKENS_PER_REQUEST,
  Number(process.env.AI_MAX_TOKENS_PER_DAY || 120000)
);
const AI_MAX_PROMPT_CHARS = Math.max(
  10_000,
  Number(process.env.AI_MAX_PROMPT_CHARS || 60_000)
);
const AI_MAX_IMAGE_CHARS = Math.max(
  1_000_000,
  Number(process.env.AI_MAX_IMAGE_CHARS || 20_000_000)
);

async function requireAiUser(req, res, requestedTokens = 0) {
  const auth = String(req.headers.authorization || "");
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const token = req.headers["x-session-token"] || bearer;
  const user = await getSessionUser(token);
  if (!user) {
    res.status(401).json({ ok: false, error: "login_required" });
    return null;
  }
  if (user.banned) {
    res.status(403).json({ ok: false, error: "account_blocked" });
    return null;
  }

  const now = Date.now();
  const key = String(user.email || req.ip || "unknown");
  const old = aiUsage.get(key);
  const record = old && now - old.dayStart < 86_400_000
    ? old
    : { minuteStart: now, minuteCount: 0, dayStart: now, dayCount: 0, tokenCount: 0 };
  if (now - record.minuteStart >= 60_000) {
    record.minuteStart = now;
    record.minuteCount = 0;
  }
  const reservedTokens = Math.min(
    Math.max(Number(requestedTokens) || 12000, 1000),
    AI_MAX_TOKENS_PER_REQUEST
  );
  if (
    record.minuteCount >= AI_PER_MINUTE_LIMIT ||
    record.dayCount >= AI_PER_DAY_LIMIT ||
    record.tokenCount + reservedTokens > AI_MAX_TOKENS_PER_DAY
  ) {
    res.status(429).json({
      ok: false,
      error: "ai_usage_limit",
      message: "تم تجاوز حد استخدام الذكاء الاصطناعي مؤقتاً."
    });
    return null;
  }
  record.minuteCount += 1;
  record.dayCount += 1;
  record.tokenCount += reservedTokens;
  aiUsage.set(key, record);
  return user;
}

// تسجيل أحداث إدارية حرجة (Audit Log)
async function auditLog(action, actor, details = {}) {
  try {
    await db.query(
      `CREATE TABLE IF NOT EXISTS audit_log (
        id SERIAL PRIMARY KEY,
        action TEXT NOT NULL,
        actor TEXT,
        details JSONB,
        ip TEXT,
        ts BIGINT NOT NULL
      )`
    );
    await db.query(
      "INSERT INTO audit_log (action, actor, details, ip, ts) VALUES ($1,$2,$3,$4,$5)",
      [String(action), String(actor || "unknown"), JSON.stringify(details || {}), String(details.ip || ""), Date.now()]
    );
  } catch (e) { console.warn("audit_log error:", e.message); }
}

// ══════════════════════════════════════════════
// إرسال إيميل استعادة كلمة المرور عبر Gmail SMTP
// ══════════════════════════════════════════════
const GMAIL_USER   = process.env.GMAIL_USER  || "";
const GMAIL_PASS   = process.env.GMAIL_APP_PASS || "";
const RESEND_KEY   = process.env.RESEND_API_KEY || "";
// FRONTEND_URL: رابط صفحة reset-password.html
const FRONTEND_URL = process.env.FRONTEND_URL || "https://aplus-server-w6wb.onrender.com";

async function _sendViaResend(toEmail, subject, htmlBody) {
  const fromAddr = process.env.RESEND_FROM || "A+ الطبي <onboarding@resend.dev>";
  const body = JSON.stringify({ from: fromAddr, to: [toEmail], subject, html: htmlBody });
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('resend-timeout')), 12000);
    const req = https.request({
      hostname: 'api.resend.com', path: '/emails', method: 'POST',
      headers: {
        'Authorization': `Bearer ${RESEND_KEY}`,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body)
      }
    }, res => {
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        clearTimeout(timeout);
        if (res.statusCode >= 200 && res.statusCode < 300) resolve(true);
        else reject(new Error(`resend-${res.statusCode}: ${d}`));
      });
    });
    req.on('error', e => { clearTimeout(timeout); reject(e); });
    req.write(body);
    req.end();
  });
}

async function sendResetEmail(toEmail, token, fullName) {
  const resetLink = `${FRONTEND_URL}/reset-password.html?token=${token}`;
  const displayName = fullName || "المستخدم";

  const htmlBody = `
<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>استعادة كلمة المرور — A+ الطبي</title></head>
<body style="margin:0;padding:0;background:#0a0a0f;font-family:'Segoe UI',Tahoma,Arial,sans-serif;direction:rtl;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0f;padding:40px 16px;">
    <tr><td align="center">
      <table width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%;">

        <!-- Header -->
        <tr><td style="background:linear-gradient(135deg,#1a0a3a 0%,#2d0f5e 50%,#1a0a3a 100%);border-radius:20px 20px 0 0;padding:40px 32px 32px;text-align:center;border:1px solid #d4af3733;">
          <div style="font-size:2.8rem;margin-bottom:8px;">⚕️</div>
          <div style="font-size:2rem;font-weight:900;background:linear-gradient(135deg,#d4af37,#f0d060,#b8960c);-webkit-background-clip:text;-webkit-text-fill-color:transparent;background-clip:text;letter-spacing:1px;direction:ltr;">A+ الطبي</div>
          <div style="color:#9b7fd4;font-size:0.78rem;margin-top:4px;letter-spacing:0.5px;">ذكاء اصطناعي طبي متقدم</div>
          <div style="width:60px;height:2px;background:linear-gradient(90deg,transparent,#d4af37,transparent);margin:16px auto 0;"></div>
        </td></tr>

        <!-- Body -->
        <tr><td style="background:#110d1f;border:1px solid #2d1f4a;border-top:none;padding:36px 32px;">
          <h2 style="color:#e8e0f8;font-size:1.25rem;font-weight:800;margin:0 0 12px;">مرحباً، ${displayName} 👋</h2>
          <p style="color:#9b8ec4;font-size:0.93rem;line-height:1.7;margin:0 0 24px;">
            تلقّينا طلباً لإعادة تعيين كلمة المرور الخاصة بحسابك في منصة <strong style="color:#d4af37;">A+ الطبي</strong>.
            إذا لم تطلب ذلك، يمكنك تجاهل هذا الإيميل بأمان.
          </p>

          <!-- Countdown info -->
          <div style="background:#1a1030;border:1px solid #3d2a6a;border-radius:12px;padding:14px 18px;margin-bottom:28px;display:flex;align-items:center;gap:10px;">
            <span style="font-size:1.4rem;">⏱️</span>
            <span style="color:#c4b5e8;font-size:0.85rem;">هذا الرابط صالح لمدة <strong style="color:#d4af37;">60 دقيقة</strong> فقط من وقت الإرسال.</span>
          </div>

          <!-- CTA Button -->
          <div style="text-align:center;margin:28px 0;">
            <a href="${resetLink}" style="display:inline-block;padding:15px 40px;background:linear-gradient(135deg,#d4af37,#b8960c,#d4af37);color:#0a0a0f;font-size:1rem;font-weight:900;text-decoration:none;border-radius:12px;letter-spacing:0.3px;box-shadow:0 6px 24px rgba(212,175,55,0.4);">
              🔑 إعادة تعيين كلمة المرور
            </a>
          </div>

          <!-- Link fallback -->
          <div style="background:#0d0819;border:1px solid #2a1f48;border-radius:10px;padding:14px 16px;margin-top:16px;">
            <p style="color:#7a6d9a;font-size:0.75rem;margin:0 0 6px;">أو انسخ هذا الرابط في متصفحك:</p>
            <p style="color:#8b7bd4;font-size:0.72rem;word-break:break-all;margin:0;direction:ltr;text-align:left;">${resetLink}</p>
          </div>
        </td></tr>

        <!-- Footer -->
        <tr><td style="background:#0d0819;border:1px solid #2d1f4a;border-top:none;border-radius:0 0 20px 20px;padding:20px 32px;text-align:center;">
          <p style="color:#4a3d6a;font-size:0.72rem;margin:0 0 4px;">هذا الإيميل أُرسل تلقائياً — لا ترد عليه</p>
          <p style="color:#4a3d6a;font-size:0.72rem;margin:0;">© 2025 <span style="color:#d4af3788;">A+ الطبي</span> — جميع الحقوق محفوظة</p>
        </td></tr>

      </table>
    </td></tr>
  </table>
</body>
</html>`;

  // أولاً: جرّب Resend (أكثر موثوقية على cloud)
  if (RESEND_KEY) {
    try {
      await _sendViaResend(toEmail, "🔑 استعادة كلمة المرور — A+ الطبي", htmlBody);
      console.log(`✅ [Resend] إيميل أُرسل إلى: ${toEmail}`);
      return true;
    } catch (err) {
      console.error("❌ [Resend] فشل:", err.message);
    }
  }

  // ثانياً: fallback لـ Gmail SMTP
  if (!GMAIL_USER || !GMAIL_PASS) {
    console.log(`\n📧 [DEV] رابط الاستعادة: ${resetLink}\n`);
    return true;
  }

  try {
    const transporter = nodemailer.createTransport({
      service: 'gmail',
      auth: { user: GMAIL_USER, pass: GMAIL_PASS },
      connectionTimeout: 8000,
      greetingTimeout: 8000,
      socketTimeout: 10000
    });
    const timeout = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('timeout')), 12000)
    );
    await Promise.race([
      transporter.sendMail({
        from: `"A+ الطبي" <${GMAIL_USER}>`,
        to: toEmail,
        subject: "🔑 استعادة كلمة المرور — A+ الطبي",
        html: htmlBody
      }),
      timeout
    ]);
    console.log(`✅ [Gmail] إيميل أُرسل إلى: ${toEmail}`);
    return true;
  } catch (err) {
    console.error("❌ [Gmail] خطأ:", err.message);
    return false;
  }
}

// تنظيف التوكنات المنتهية كل ساعة
setInterval(() => {
  db.query("DELETE FROM password_reset_tokens WHERE expires_at < $1 OR used = TRUE", [Date.now()])
    .catch(() => {});
  db.query("DELETE FROM email_verification_tokens WHERE expires_at < $1 OR used = TRUE", [Date.now()])
    .catch(() => {});
}, 60 * 60_000);

// ══════════════════════════════════════════════
// إرسال إيميل تأكيد البريد الإلكتروني
// ══════════════════════════════════════════════
async function sendVerificationEmail(toEmail, code, fullName) {
  const displayName = fullName || "المستخدم";
  const htmlBody = `<!DOCTYPE html>
<html dir="rtl" lang="ar">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>تأكيد الحساب — A+ الطبي</title></head>
<body style="margin:0;padding:0;background:#0a0a0f;font-family:'Segoe UI',Tahoma,Arial,sans-serif;direction:rtl;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0a0a0f;padding:40px 16px;">
    <tr><td align="center">
      <table width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;">
        <tr><td style="background:linear-gradient(135deg,#065f46 0%,#047857 50%,#064e3b 100%);border-radius:20px 20px 0 0;padding:36px 32px 28px;text-align:center;border:1px solid rgba(16,185,129,0.3);">
          <div style="font-size:2.5rem;margin-bottom:8px;">⚕️</div>
          <div style="font-size:1.9rem;font-weight:900;color:#fff;direction:ltr;">A+ الطبي</div>
          <div style="color:rgba(167,243,208,0.8);font-size:0.78rem;margin-top:4px;">تأكيد البريد الإلكتروني</div>
          <div style="width:50px;height:2px;background:linear-gradient(90deg,transparent,#10b981,transparent);margin:14px auto 0;"></div>
        </td></tr>
        <tr><td style="background:#0a1f17;border:1px solid rgba(16,185,129,0.2);border-top:none;padding:32px;">
          <h2 style="color:#d1fae5;font-size:1.15rem;font-weight:800;margin:0 0 12px;">أهلاً، ${displayName} 👋</h2>
          <p style="color:#6ee7b7;font-size:0.9rem;line-height:1.7;margin:0 0 20px;">
            شكراً لتسجيلك في <strong style="color:#10b981;">A+ الطبي</strong>. أدخل الكود أدناه لتأكيد بريدك الإلكتروني وتفعيل حسابك.
          </p>
          <div style="background:#022c22;border:2px solid rgba(16,185,129,0.4);border-radius:16px;padding:28px;text-align:center;margin:16px 0;">
            <div style="color:#6ee7b7;font-size:0.78rem;margin-bottom:10px;letter-spacing:0.5px;">كود التأكيد</div>
            <div style="font-size:2.8rem;font-weight:900;letter-spacing:14px;color:#10b981;direction:ltr;font-family:'Courier New',monospace;">${code}</div>
            <div style="color:#34d399;font-size:0.75rem;margin-top:12px;">⏱️ صالح لمدة 15 دقيقة فقط</div>
          </div>
          <div style="background:#071510;border:1px solid rgba(16,185,129,0.15);border-radius:10px;padding:14px 16px;margin-top:16px;">
            <p style="color:#4a7a60;font-size:0.78rem;margin:0;">إذا لم تسجّل في منصة A+ الطبي، يمكنك تجاهل هذا الإيميل بأمان.</p>
          </div>
        </td></tr>
        <tr><td style="background:#050f0a;border:1px solid rgba(16,185,129,0.15);border-top:none;border-radius:0 0 20px 20px;padding:18px 32px;text-align:center;">
          <p style="color:#2d5040;font-size:0.72rem;margin:0 0 4px;">هذا الإيميل أُرسل تلقائياً — لا ترد عليه</p>
          <p style="color:#2d5040;font-size:0.72rem;margin:0;">© 2025 <span style="color:rgba(16,185,129,0.5);">A+ الطبي</span> — جميع الحقوق محفوظة</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  if (RESEND_KEY) {
    try {
      await _sendViaResend(toEmail, "🔐 كود تأكيد حسابك — A+ الطبي", htmlBody);
      console.log("✅ [Resend] verification email accepted");
      return true;
    } catch (err) {
      console.error("❌ [Resend] فشل إرسال التحقق:", err.message);
    }
  }
  if (GMAIL_USER && GMAIL_PASS) {
    try {
      const transporter = nodemailer.createTransport({
        service: 'gmail',
        auth: { user: GMAIL_USER, pass: GMAIL_PASS },
        connectionTimeout: 8000,
        greetingTimeout: 8000,
        socketTimeout: 10000
      });
      await transporter.sendMail({
        from: `"A+ الطبي" <${GMAIL_USER}>`,
        to: toEmail,
        subject: "🔐 كود تأكيد حسابك — A+ الطبي",
        html: htmlBody
      });
      console.log("✅ [Gmail] verification email accepted");
      return true;
    } catch (err) {
      console.error("❌ [Gmail] فشل إرسال التحقق:", err.message);
    }
  }
  console.error(
    RESEND_KEY || (GMAIL_USER && GMAIL_PASS)
      ? "❌ Verification email failed through every configured provider"
      : "❌ Verification email provider secrets are missing"
  );
  return false;
}

function hashPassword(password) {
  const salt = randomBytes(16).toString("hex");
  const hash = scryptSync(password, salt, 64).toString("hex");
  return `${salt}:${hash}`;
}

function verifyPassword(password, stored) {
  try {
    const [salt, hash] = stored.split(":");
    if (!salt || !hash) return false;
    const hashBuf = Buffer.from(hash, "hex");
    const supplied = scryptSync(password, salt, 64);
    return hashBuf.length === supplied.length && timingSafeEqual(hashBuf, supplied);
  } catch { return false; }
}

function generateToken() { return randomBytes(40).toString("hex"); }

function generateEmployeeCode() {
  return String(randomInt(1000, 10000));
}

async function getUniqueEmployeeCode() {
  for (let attempt = 0; attempt < 100; attempt++) {
    const code = generateEmployeeCode();
    const found = await db.query("SELECT 1 FROM users WHERE employee_code=$1 LIMIT 1", [code]);
    if (!found.rows.length) return code;
  }
  throw new Error("لا توجد رموز موظفين متاحة");
}

async function ensureEmployeeCodes() {
  const rows = await db.query(
    "SELECT email, employee_code FROM users WHERE is_moderator=TRUE AND is_admin=FALSE AND deleted_at IS NULL ORDER BY email"
  );
  const used = new Set(
    rows.rows.map((row) => String(row.employee_code || "")).filter((code) => /^\d{4}$/.test(code))
  );
  for (const row of rows.rows) {
    if (/^\d{4}$/.test(String(row.employee_code || ""))) continue;
    let code = null;
    for (let attempt = 0; attempt < 100 && !code; attempt++) {
      const candidate = generateEmployeeCode();
      if (used.has(candidate)) continue;
      const collision = await db.query("SELECT 1 FROM users WHERE employee_code=$1 LIMIT 1", [candidate]);
      if (!collision.rows.length) code = candidate;
    }
    if (!code) throw new Error("لا توجد رموز موظفين متاحة");
    await db.query("UPDATE users SET employee_code=$1 WHERE email=$2", [code, row.email]);
    used.add(code);
  }
}

// ══════════════════════════════════════════════
// حماية Brute Force — تتبع IPs المشبوهة في الذاكرة
// ══════════════════════════════════════════════
const MAX_FAIL_PER_IP = 15;        // أقصى محاولات فاشلة لكل IP قبل الحظر المؤقت
const IP_BAN_DURATION = 15 * 60_000; // 15 دقيقة حظر IP
const ipFailMap = new Map(); // ip → { count, bannedUntil }

function getClientIp(req) {
  return (
    req.headers["x-forwarded-for"]?.split(",")[0]?.trim() ||
    req.headers["x-real-ip"] ||
    req.socket?.remoteAddress ||
    "unknown"
  );
}

function isIpBanned(ip) {
  const entry = ipFailMap.get(ip);
  if (!entry) return false;
  if (entry.bannedUntil && Date.now() < entry.bannedUntil) return true;
  if (entry.bannedUntil && Date.now() >= entry.bannedUntil) {
    ipFailMap.delete(ip); // رُفع الحظر
    return false;
  }
  return false;
}

function recordIpFail(ip) {
  const entry = ipFailMap.get(ip) || { count: 0, bannedUntil: 0 };
  entry.count++;
  if (entry.count >= MAX_FAIL_PER_IP) {
    entry.bannedUntil = Date.now() + IP_BAN_DURATION;
    console.warn(`🚫 IP محظور مؤقتاً: ${ip} (${entry.count} محاولة فاشلة)`);
  }
  ipFailMap.set(ip, entry);
}

function resetIpFails(ip) {
  ipFailMap.delete(ip);
}

// تنظيف الذاكرة كل ساعة
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of ipFailMap.entries()) {
    if (!entry.bannedUntil || now >= entry.bannedUntil) ipFailMap.delete(ip);
  }
}, 60 * 60_000);

// ثوابت قفل الحساب
const ACCOUNT_LOCK_ATTEMPTS = 5;   // عدد المحاولات الفاشلة قبل قفل الحساب
const ACCOUNT_LOCK_DURATION = 15 * 60_000; // 15 دقيقة قفل

// Cache بسيط للجلسات — يقلل queries
const sessionCache = new Map();
const SESSION_CACHE_TTL = 30_000; // 30 ثانية

async function getSessionUser(token) {
  if (!token) return null;
  const cached = sessionCache.get(token);
  if (cached && Date.now() - cached.ts < SESSION_CACHE_TTL) return cached.user;
  const s = await db.query("SELECT user_id FROM sessions WHERE token=$1", [token]);
  if (!s.rows.length) { sessionCache.delete(token); return null; }
  const u = await db.query(
    "SELECT * FROM users WHERE email=$1 AND deleted_at IS NULL", [s.rows[0].user_id]
  );
  const user = u.rows[0] || null;
  if (user) {
    sessionCache.set(token, { user, ts: Date.now() });
    // تحديث last_used بدون انتظار
    db.query("UPDATE sessions SET last_used=$1 WHERE token=$2", [Date.now(), token]).catch(() => {});
    db.query("UPDATE users SET last_seen=$1 WHERE email=$2", [Date.now(), user.email]).catch(() => {});
  }
  return user;
}

function invalidateSessionCache(email) {
  for (const [k, v] of sessionCache.entries()) {
    if (v.user?.email === email) sessionCache.delete(k);
  }
}



// صلاحيات المشرف المسموح بها — تُحفظ في السيرفر وتُعاد مع كل جلسة
const MODERATOR_PERMISSION_KEYS = new Set([
  "canViewDashboard", "canManageUsers", "canManageAds", "canAddCodes",
  "canManageActivations", "canManageSubscriptions", "canViewFeedback",
  "canManageSettings", "canManageModerators", "canViewStats", "canManageServices",
  "canManageStore", "canManageDictionary", "canManageSocial", "canManageBanners",
  "canManageQuotes", "canManageServiceSettings", "canManageBans", "canManageApi",
  "canManageTutors", "canManageErrors", "canSendBroadcasts", "canUseStamp",
  "canViewReports", "canViewAuditLog",
  "canPrintCustom", "canPrintServices", "canPrintUsers",
  "canPrintSubscriptions", "canPrintInvoices",
  "canViewFinance", "canManageFinance"
]);

function sanitizePermissions(value) {
  const input = value && typeof value === "object" && !Array.isArray(value) ? value : {};
  const output = {};
  for (const key of MODERATOR_PERMISSION_KEYS) {
    if (input[key] === true) output[key] = true;
  }
  return output;
}

function formatUser(u) {
  return {
    email: u.email,
    fullName: u.full_name,
    isAdmin: u.is_admin,
    isSuperAdmin: u.is_super_admin,
    isModerator: u.is_moderator,
    staffRole: u.staff_role || (u.is_moderator ? "moderator" : ""),
    permissions: u.permissions || {},
    premiumExpiry: Number(u.premium_expiry) || 0,
    trialCounters: u.trial_counters || {},
    points: u.points || 0,
    badges: u.badges || [],
    usageCount: u.usage_count || 0,
    rank: u.rank || "طالب ⭐",
    banned: u.banned || false,
    activationCode: u.activation_code || null,
    employeeCode: u.employee_code || null,
    deviceFingerprint: u.device_fingerprint || null,
    createdAt: u.created_at || 0,
    lastSeen: u.last_seen || 0,
    loginAttempts: Number(u.login_attempts) || 0,
    lockedUntil: Number(u.locked_until) || 0,
  };
}

// ══════════════════════════════════════════════
// 4. SSE — البث المباشر الحقيقي
// ══════════════════════════════════════════════
const sseClients = new Map(); // id → res
let sseIdCounter = 0;
const streamTickets = new Map();
const pendingApplicationErrors = [];

const SUPPORT_ERROR_NUMBERS = Object.freeze({
  connection: 394,
  database: 395,
  service: 396,
  timeout: 397,
  access: 398,
  unexpected: 399,
});

function sanitizeMonitorText(value, maxLength = 700) {
  return String(value || "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .replace(/\b(authorization|password|secret|token|api[_-]?key)\s*[:=]\s*[^\s,&]+/gi, "$1=[redacted]")
    .replace(/([?&](?:authorization|password|secret|token|api[_-]?key)=)[^&\s]*/gi, "$1[redacted]")
    .replace(/\b(?:sk-or-v1-|sk-|gsk_)[A-Za-z0-9_-]{12,}\b/g, "[redacted-key]")
    .replace(/\bAIza[0-9A-Za-z_-]{25,}\b/g, "[redacted-key]")
    .slice(0, maxLength);
}

function classifySupportError(details = {}) {
  const category = String(details.category || "").toLowerCase();
  const message = String(details.message || "").toLowerCase();
  const status = Number(details.statusCode) || 0;
  if ([408, 499, 504].includes(status) || /http\s*499|client closed request|request closed|timeout|timed ?out|etimedout|esockettimedout|deadline|مهلة|انتهت المهلة|انقطع الاتصال/.test(category + " " + message)) {
    return SUPPORT_ERROR_NUMBERS.timeout;
  }
  if (/network|connection|fetch|connect|econn|ehostunreach|enotfound|socket|اتصال|شبك/.test(category + " " + message)) {
    return SUPPORT_ERROR_NUMBERS.connection;
  }
  if (/database|postgres|pool|قاعدة البيانات/.test(category + " " + message)) {
    return SUPPORT_ERROR_NUMBERS.database;
  }
  if (status === 401 || status === 403 || /permission|forbidden|unauthorized|صلاحية|مصرح/.test(category + " " + message)) {
    return SUPPORT_ERROR_NUMBERS.access;
  }
  if (status >= 500 || /server|service|الخادم|الخدمة/.test(category + " " + message)) {
    return SUPPORT_ERROR_NUMBERS.service;
  }
  return SUPPORT_ERROR_NUMBERS.unexpected;
}

function supportErrorCategory(errorNumber) {
  return Object.keys(SUPPORT_ERROR_NUMBERS).find((key) => SUPPORT_ERROR_NUMBERS[key] === errorNumber) || "unexpected";
}

function broadcastAdminEvent(data) {
  const eventType = data.type || "message";
  const payload = `event: ${eventType}\ndata: ${JSON.stringify(data)}\n\n`;
  const dead = [];
  for (const [id, client] of sseClients) {
    if (eventType === "service_analytics_update") {
      if (!client._isAdmin && !client._canViewStats) continue;
    } else if (!client._isAdmin) continue;
    try { client.write(payload); } catch { dead.push(id); }
  }
  dead.forEach((id) => sseClients.delete(id));
}

async function persistApplicationError(item) {
  const result = await db.query(
    `INSERT INTO app_errors
       (fingerprint, error_number, category, message, source, user_email, request_path,
        http_method, status_code, stack, created_at, last_seen, occurrences, status)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,1,'open')
     ON CONFLICT (fingerprint) DO UPDATE
       SET occurrences = app_errors.occurrences + 1,
            last_seen = EXCLUDED.last_seen,
             status = 'open',
             resolution_note = '',
             resolved_by = '',
             resolved_at = 0
     RETURNING id, error_number AS "errorNumber", category, message, source,
               user_email AS "userEmail", request_path AS path, http_method AS method,
               status_code AS "statusCode", stack, created_at AS "createdAt",
                last_seen AS "lastSeen", occurrences, status,
                resolution_note AS "resolutionNote", resolved_by AS "resolvedBy",
                resolved_at AS "resolvedAt"`,
    [
      item.fingerprint, item.errorNumber, item.category, item.message, item.source,
      item.userEmail, item.path, item.method, item.statusCode, item.stack, item.createdAt,
    ]
  );
  return result.rows[0];
}

async function recordApplicationError(details = {}) {
  const createdAt = Number(details.createdAt) || Date.now();
  const message = sanitizeMonitorText(details.message || "حدث خطأ غير محدد", 700);
  const errorNumber = classifySupportError({ ...details, message });
  let userEmail = String(details.userEmail || "").trim().toLowerCase().slice(0, 255);
  if (!userEmail && details.req) {
    try {
      const authHeader = String(details.req.headers.authorization || "");
      const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7) : "";
      const token = String(details.req.headers["x-session-token"] || bearer);
      const user = token ? await getSessionUser(token) : null;
      userEmail = String(user?.email || "").trim().toLowerCase().slice(0, 255);
    } catch {}
  }
  const path = sanitizeMonitorText(String(details.path || "").split("?")[0], 300);
  const category = supportErrorCategory(errorNumber);
  const source = sanitizeMonitorText(details.source || "server", 40);
  const method = sanitizeMonitorText(details.method || "", 12).toUpperCase();
  const stack = sanitizeMonitorText(details.stack || "", 3000);
  const fingerprintBase = [errorNumber, category, source, userEmail, path, method, message].join("|").slice(0, 900);
  const fingerprint = `${fingerprintBase}|${Math.floor(createdAt / 300000)}`;
  const item = {
    fingerprint, errorNumber, category, message, source, userEmail, path, method, stack,
    statusCode: Math.max(0, Number(details.statusCode) || 0), createdAt,
  };

  if (shuttingDown) return { persisted: false, errorNumber, id: null };
  try {
    if (!dbReady) throw new Error("database_not_ready");
    const row = await persistApplicationError(item);
    broadcastAdminEvent({
      type: "application_error",
      errorNumber,
      category,
      message,
      userEmail,
      path,
      source,
      errorId: Number(row?.id) || null,
      createdAt,
    });
    return { persisted: true, errorNumber, id: Number(row?.id) || null };
  } catch (error) {
    if (pendingApplicationErrors.length >= 250) pendingApplicationErrors.shift();
    pendingApplicationErrors.push(item);
    console.error("application error stored in memory until database recovery:", error?.message || error);
    return { persisted: false, errorNumber, id: null };
  }
}

async function flushPendingApplicationErrors() {
  if (shuttingDown) return;
  for (let count = 0; count < 20 && pendingApplicationErrors.length; count++) {
    const item = pendingApplicationErrors[0];
    try {
      if (!dbReady) return;
      const row = await persistApplicationError(item);
      pendingApplicationErrors.shift();
      broadcastAdminEvent({
        type: "application_error",
        errorNumber: item.errorNumber,
        category: item.category,
        message: item.message,
        userEmail: item.userEmail,
        path: item.path,
        source: item.source,
        errorId: Number(row?.id) || null,
        createdAt: item.createdAt,
      });
    } catch {
      return;
    }
  }
}

let watchdogRunning = false;
let databaseWatchdogState = "starting";
let databaseWatchdogLastCheck = 0;
function startErrorWatchdog() {
  const check = async () => {
    if (shuttingDown || watchdogRunning) return;
    watchdogRunning = true;
    databaseWatchdogLastCheck = Date.now();
    try {
      if (!dbReady) {
        await initDB();
        dbReady = true;
        dbInitError = null;
      } else {
        await db.query("SELECT 1");
      }
      if (databaseWatchdogState === "offline") {
        databaseWatchdogState = "online";
        broadcastAdminEvent({ type: "monitor_status", status: "online", checkedAt: databaseWatchdogLastCheck });
      } else {
        databaseWatchdogState = "online";
      }
      await flushPendingApplicationErrors();
    } catch (error) {
      if (shuttingDown) return;
      if (databaseWatchdogState !== "offline") {
        databaseWatchdogState = "offline";
        await recordApplicationError({
          category: "database",
          message: `فشل فحص اتصال قاعدة البيانات: ${error?.message || "unknown"}`,
          source: "monitor",
          path: "/api/healthz",
          statusCode: 503,
        });
      }
    } finally {
      watchdogRunning = false;
    }
  };
  if (shuttingDown) return;
  void check();
  watchdogTimer = setInterval(check, 30_000);
  watchdogTimer.unref?.();
}

setInterval(() => {
  const now = Date.now();
  for (const [ticket, item] of streamTickets) {
    if (item.expiresAt <= now) streamTickets.delete(ticket);
  }
}, 60_000).unref?.();

function broadcastEvent(data, targetEmail = null) {
  const eventType = data.type || "message";
  // الإعدادات تُجلب عبر endpoints المحمية/العامة؛ لا تُبث قيمها أو مفاتيحها.
  const eventData = eventType === "settings_updated" ? { type: eventType } : data;
  const payload   = `event: ${eventType}\ndata: ${JSON.stringify(eventData)}\n\n`;
  const adminOnlyTypes = new Set(["users_updated", "codes_updated", "feedback_received"]);
  const privateEmail = String(data.email || "").trim().toLowerCase();
  const target = String(targetEmail || "").trim().toLowerCase();
  const dead = [];

  for (const [id, client] of sseClients) {
    const clientEmail = String(client._email || "").trim().toLowerCase();
    // الرسائل الموجهة لا تصل إلا لصاحب الحساب.
    if (target && clientEmail !== target) continue;
    // قوائم الإدارة لا تُعلن للزوار أو المستخدمين العاديين.
    if (adminOnlyTypes.has(eventType) && !client._isAdmin) continue;
    // أي حدث يتضمن بريد مستخدم يقتصر على صاحب الحساب والمدير.
    if (privateEmail && clientEmail !== privateEmail && !client._isAdmin) continue;
    try {
      client.write(payload);
    } catch {
      dead.push(id);
    }
  }
  dead.forEach((id) => sseClients.delete(id));
}

// Heartbeat كل 20 ثانية — يمنع انتهاء مهلة الاتصال
setInterval(() => {
  const ping = `: ping ${Date.now()}\n\n`;
  const dead = [];
  for (const [id, client] of sseClients) {
    try { client.write(ping); } catch { dead.push(id); }
  }
  dead.forEach((id) => sseClients.delete(id));
}, 20_000);

// ══════════════════════════════════════════════
// 5. Express Setup
// ══════════════════════════════════════════════
const app = express();
app.set("trust proxy", 1);

app.use(compression({ level: 6, threshold: 512 }));
app.use(helmet({
  contentSecurityPolicy: false,
  crossOriginEmbedderPolicy: false,
  crossOriginResourcePolicy: false,
}));
app.use(cors({
  origin: "*",
  methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
  allowedHeaders: [
    "Content-Type","Authorization","x-session-token","x-device-fingerprint",
    "x-admin-key","x-aplus-print-id","x-request-id","Accept","Cache-Control","X-Requested-With"
  ],
  exposedHeaders: ["x-session-token"],
  optionsSuccessStatus: 204,
  credentials: false,
}));

// أضف أرقام الدعم أيضاً لردود محدد المعدل التي قد تنتهي قبل معالج الأخطاء الرئيسي.
app.use((req, res, next) => {
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    if (
      res.statusCode >= 400 &&
      body &&
      typeof body === "object" &&
      !Array.isArray(body)
    ) {
      body = {
        ...body,
        errorNumber: Number(body.errorNumber) || classifySupportError({
          message: body.msg || body.message || body.error || "",
          statusCode: res.statusCode,
        }),
      };
    }
    return originalJson(body);
  };
  next();
});

// Rate limiting مرن — auth له حد منفصل، API العام لا يعيد احتساب auth
// حد تسجيل الدخول: 10 محاولات فقط في الدقيقة لكل IP
app.use("/api/auth", rateLimit({
  windowMs: 60_000, max: 10,
  message: { ok: false, msg: "⚠️ محاولات كثيرة جداً. انتظر دقيقة ثم حاول مجدداً." },
  standardHeaders: true, legacyHeaders: false,
  skipSuccessfulRequests: true, // لا يُحسب الدخول الناجح ضمن الحد
}));
app.use("/api", rateLimit({
  windowMs: 60_000, max: 600,
  standardHeaders: true, legacyHeaders: false,
  skip: (req) => req.path.startsWith("/auth"), // لا تعيد احتساب auth
}));
app.use("/api/openrouter", rateLimit({
  windowMs: 60_000,
  max: Math.max(1, Number(process.env.AI_GLOBAL_PER_MINUTE || 20)),
  standardHeaders: true,
  legacyHeaders: false
}));

const AI_DIAGNOSTIC_PATHS = new Set([
  "/api/ai/call",
  "/api/openrouter/stream",
  "/api/openrouter/vision",
]);
function aiDiagnostic(req, event, details = {}) {
  console.info("[AI_DIAG]", JSON.stringify({
    event,
    requestId: req.aiRequestId || null,
    method: req.method,
    path: req.path,
    ...details,
  }));
}
// سجّل الوصول قبل تحليل JSON حتى تظهر أيضاً أخطاء الحجم/JSON المرفوضة مبكراً.
app.use((req, res, next) => {
  if (!AI_DIAGNOSTIC_PATHS.has(req.path)) return next();
  const suppliedId = String(req.headers["x-request-id"] || "").trim();
  req.aiRequestId = /^[A-Za-z0-9._:-]{8,100}$/.test(suppliedId)
    ? suppliedId
    : randomBytes(12).toString("hex");
  req.aiStartedAt = Date.now();
  res.setHeader("x-aplus-request-id", req.aiRequestId);
  aiDiagnostic(req, "request_received", {
    contentType: String(req.headers["content-type"] || "").slice(0, 100),
    contentLength: Number(req.headers["content-length"]) || null,
  });
  const originalJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400 && body && typeof body === "object" && !Array.isArray(body)) {
      aiDiagnostic(req, "request_rejected", {
        statusCode: res.statusCode,
        error: sanitizeMonitorText(body.error || body.msg || body.message || "request_failed", 180),
        detail: sanitizeMonitorText(body.detail || body.message || "", 500),
      });
      body = { ...body, requestId: req.aiRequestId, statusCode: res.statusCode };
    }
    return originalJson(body);
  };
  res.once("finish", () => {
    if (res.statusCode < 400) {
      aiDiagnostic(req, "response_finished", {
        statusCode: res.statusCode,
        durationMs: Date.now() - req.aiStartedAt,
      });
    }
  });
  next();
});

app.use(express.json({
  limit: "100mb",
  verify: (req, _res, buf) => {
    if (String(req.originalUrl || "").split("?")[0] === "/api/webhooks/salla") {
      req.rawBody = Buffer.from(buf);
    }
  }
}));
app.use(express.urlencoded({ extended: true, limit: "100mb" }));

function normalizeDeviceFingerprint(value) {
  const fingerprint = String(value || "").trim();
  return /^[A-Za-z0-9._:-]{16,128}$/.test(fingerprint) ? fingerprint : "";
}

let deviceLockSettingCache = { value: false, expiresAt: 0 };
async function isDeviceLockEnabled() {
  if (deviceLockSettingCache.expiresAt > Date.now()) return deviceLockSettingCache.value;
  try {
    const result = await db.query("SELECT value FROM settings WHERE key=$1", ["deviceLockEnabled"]);
    const value = result.rows[0]?.value === true || String(result.rows[0]?.value || "").toLowerCase() === "true";
    deviceLockSettingCache = { value, expiresAt: Date.now() + 30_000 };
    return value;
  } catch {
    return false;
  }
}

async function claimDeviceFingerprint(email, providedFingerprint, force = false) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  const fingerprint = normalizeDeviceFingerprint(providedFingerprint);
  const result = await db.query(
    "SELECT device_fingerprint,premium_expiry,is_admin,is_super_admin,is_moderator FROM users WHERE email=$1 AND deleted_at IS NULL",
    [normalizedEmail]
  );
  const user = result.rows[0];
  if (!user) return { ok: false, error: "user_not_found" };
  if (user.is_admin || user.is_super_admin || user.is_moderator) return { ok: true, fingerprint: null };
  let bound = String(user.device_fingerprint || "").trim();
  const requiresLock = force || Number(user.premium_expiry) > Date.now() || !!bound || await isDeviceLockEnabled();
  if (!requiresLock) return { ok: true, fingerprint: bound || null };
  if (!fingerprint) return { ok: false, error: "missing" };
  if (bound && bound !== fingerprint) return { ok: false, error: "mismatch" };
  if (!bound) {
    const claimed = await db.query(
      "UPDATE users SET device_fingerprint=$1 WHERE email=$2 AND (device_fingerprint IS NULL OR TRIM(device_fingerprint)='') RETURNING device_fingerprint",
      [fingerprint, normalizedEmail]
    );
    if (claimed.rows.length) bound = String(claimed.rows[0].device_fingerprint || "");
    else {
      const fresh = await db.query("SELECT device_fingerprint FROM users WHERE email=$1", [normalizedEmail]);
      bound = String(fresh.rows[0]?.device_fingerprint || "");
    }
  }
  if (bound !== fingerprint) return { ok: false, error: "mismatch" };
  invalidateSessionCache(normalizedEmail);
  return { ok: true, fingerprint: bound };
}

app.use(async (req, res, next) => {
  const path = String(req.path || "");
  if (!path.startsWith("/api/") ||
      ["/api/auth/login", "/api/auth/register", "/api/auth/verify-email", "/api/auth/resend-verification", "/api/auth/logout", "/api/webhooks/salla"].includes(path)) {
    return next();
  }
  const authorization = String(req.headers.authorization || "");
  const bearer = authorization.startsWith("Bearer ") ? authorization.slice(7) : "";
  const token = String(req.headers["x-session-token"] || bearer || "");
  if (!token) return next();
  try {
    const user = await getSessionUser(token);
    if (!user || user.is_admin || user.is_super_admin || user.is_moderator) return next();
    const requiresLock = Number(user.premium_expiry) > Date.now() || !!user.device_fingerprint || await isDeviceLockEnabled();
    if (!requiresLock) return next();
    const fingerprint = normalizeDeviceFingerprint(req.headers["x-device-fingerprint"]);
    if (!fingerprint) {
      return res.status(428).json({ ok: false, deviceLocked: true, msg: "تعذر التحقق من هذا الجهاز. أعد تسجيل الدخول." });
    }
    let bound = String(user.device_fingerprint || "").trim();
    if (!bound) {
      const claimed = await db.query(
        "UPDATE users SET device_fingerprint=$1 WHERE email=$2 AND (device_fingerprint IS NULL OR TRIM(device_fingerprint)='') RETURNING device_fingerprint",
        [fingerprint, user.email]
      );
      if (claimed.rows.length) {
        bound = String(claimed.rows[0].device_fingerprint || "");
        invalidateSessionCache(user.email);
      } else {
        const fresh = await db.query("SELECT device_fingerprint FROM users WHERE email=$1", [user.email]);
        bound = String(fresh.rows[0]?.device_fingerprint || "");
      }
    }
    if (bound && bound !== fingerprint) {
      return res.status(403).json({ ok: false, deviceLocked: true, msg: "هذا الحساب مرتبط بجهاز آخر." });
    }
    next();
  } catch (error) {
    console.error("device lock check:", error?.message || error);
    next();
  }
});

// نموذج الطباعة اختياري للإجراءات العامة؛ عند إرفاق نموذج مفعّل يظل لمرة واحدة.
app.use(async (req, res, next) => {
  if (!String(req.path || "").startsWith("/api/") || !isAdminManagementMutation(req)) return next();
  const printId = String(req.headers["x-aplus-print-id"] || "").trim().slice(0, 80);
  if (!printId) return next();
  try {
    if (!(await isAdminRequest(req))) return next();
    const token = String(req.headers["x-session-token"] || "");
    const actor = req.adminActor || (token ? await getSessionUser(token) : null);
    const actorEmail = String(actor?.email || "").trim().toLowerCase();
    const reservationId = randomBytes(12).toString("hex");
    const now = Date.now();
    const path = String(req.originalUrl || req.path || "").split("?")[0].slice(0, 300);
    const method = String(req.method || "").toUpperCase().slice(0, 12);
    const reserved = await db.query(
      `UPDATE admin_print_forms
       SET reserved_by=$2, reserved_until=$3
       WHERE id=$1 AND status='printed' AND used_at=0 AND expires_at>$4
         AND (assigned_email='' OR LOWER(assigned_email)=LOWER($5))
         AND (reserved_until=0 OR reserved_until<$4)
       RETURNING id`,
      [printId, reservationId, now + 60_000, now, actorEmail]
    );
    if (!reserved.rowCount) {
      return res.status(428).json({
        ok: false,
        error: "admin_print_invalid",
        msg: "نموذج الطباعة غير صالح أو منتهي أو مخصص لموظف آخر",
      });
    }
    req.aplusPrintAuthorization = { id: printId, reservationId, actorEmail, path, method };
    res.once("finish", () => {
      const auth = req.aplusPrintAuthorization;
      if (!auth) return;
      const succeeded = res.statusCode >= 200 && res.statusCode < 400;
      const query = succeeded
        ? `UPDATE admin_print_forms
           SET status='used',used_at=$1,used_by=$2,used_path=$3,used_method=$4,reserved_by='',reserved_until=0
           WHERE id=$5 AND reserved_by=$6`
        : `UPDATE admin_print_forms SET reserved_by='',reserved_until=0 WHERE id=$1 AND reserved_by=$2`;
      const values = succeeded
        ? [Date.now(), auth.actorEmail, auth.path, auth.method, auth.id, auth.reservationId]
        : [auth.id, auth.reservationId];
      void db.query(query, values).catch((error) => console.warn("optional print authorization finalization failed:", error?.message || error));
      if (succeeded) void auditLog("admin_print_form_used", auth.actorEmail, { printFormId: auth.id, path: auth.path, method: auth.method });
    });
    next();
  } catch (error) {
    console.error("optional print authorization check failed:", error?.message || error);
    res.status(503).json({ ok: false, error: "admin_print_service_unavailable", msg: "تعذر التحقق من نموذج الطباعة" });
  }
});

// يضيف رقم دعم ثابتاً لكل استجابة خطأ، ويسجل استجابات الخادم 5xx تلقائياً.
app.use((req, res, next) => {
  const captureResponseError = (body) => {
    if (req.path === "/api/errors/report") return;
    if (res.statusCode >= 500 && !res.locals.applicationErrorCaptured) {
      res.locals.applicationErrorCaptured = true;
      const rawMessage = body && typeof body === "object"
        ? (body.msg || body.message || body.error || `HTTP ${res.statusCode}`)
        : `HTTP ${res.statusCode}`;
      void recordApplicationError({
        req,
        category: supportErrorCategory(classifySupportError({ message: rawMessage, statusCode: res.statusCode })),
        message: rawMessage,
        source: "server",
        path: req.originalUrl || req.path,
        method: req.method,
        statusCode: res.statusCode,
      });
    }
  };

  const originalJson = res.json.bind(res);
  res.json = (body) => {
    let responseBody = body;
    if (
      res.statusCode >= 400 &&
      body &&
      typeof body === "object" &&
      !Array.isArray(body)
    ) {
      const errorNumber = Number(body.errorNumber) || classifySupportError({
        message: body.msg || body.message || body.error || "",
        statusCode: res.statusCode,
      });
      responseBody = { ...body, errorNumber };
    }
    captureResponseError(responseBody);
    return originalJson(responseBody);
  };

  res.once("finish", () => {
    if (res.statusCode >= 500 && !res.locals.applicationErrorCaptured) {
      captureResponseError(null);
    }
  });
  next();
});

// ══════════════════════════════════════════════
// 6. Health & Ping
// ══════════════════════════════════════════════
app.get("/api/healthz", (_req, res) => {
  if (!dbReady) {
    return res.status(503).json({ status: "starting", message: "قاعدة البيانات قيد التشغيل" });
  }
  res.json({ status: "ok", time: Date.now(), clients: sseClients.size });
});

// نماذج الطباعة الإدارية — اختيارية للإجراءات العامة، وتبقى مقيّدة عند استخدامها.
function formatAdminPrintForm(row) {
  return {
    id: row.id,
    title: row.title,
    assignedEmail: row.assigned_email || "",
    details: row.details || "",
    createdBy: row.created_by,
    createdAt: Number(row.created_at) || 0,
    printedAt: Number(row.printed_at) || 0,
    approvedAt: Number(row.approved_at) || 0,
    expiresAt: Number(row.expires_at) || 0,
    status: row.status,
    usedAt: Number(row.used_at) || 0,
    usedBy: row.used_by || "",
    usedPath: row.used_path || "",
    usedMethod: row.used_method || "",
    documentType: row.document_type || "إجراء إداري",
    recipient: row.recipient || "",
    subject: row.subject || "",
    link: row.document_link || "",
    attachmentName: row.attachment_name || "",
    attachmentMime: row.attachment_mime || "",
    attachmentSize: Number(row.attachment_size) || 0,
  };
}

app.get("/api/admin/print-forms", async (req, res) => {
  try {
    const actor = await getPrintFormActor(req, false);
    if (!actor) return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });
    const result = actor.isManager ? await db.query(
          `SELECT id,title,assigned_email,details,created_by,created_at,printed_at,approved_at,expires_at,status,
                  used_at,used_by,used_path,used_method,document_type,recipient,subject,document_link,
                  attachment_name,attachment_mime,attachment_size
           FROM admin_print_forms WHERE approved_at>0 ORDER BY approved_at DESC`
    ) : await db.query(
      `SELECT id,title,assigned_email,details,created_by,created_at,printed_at,approved_at,expires_at,status,
              used_at,used_by,used_path,used_method,document_type,recipient,subject,document_link,
              attachment_name,attachment_mime,attachment_size
       FROM admin_print_forms
       WHERE LOWER(assigned_email)=LOWER($1) AND status='printed'
         AND used_at=0 AND expires_at>$2
       ORDER BY printed_at DESC`,
      [actor.email, Date.now()]
    );
    res.json({ ok: true, forms: result.rows.map(formatAdminPrintForm) });
  } catch (error) {
    console.error("admin print forms list failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "print_forms_list_failed", msg: "تعذر تحميل نماذج الطباعة" });
  }
});

app.get("/api/admin/print-forms/:id/attachment", async (req, res) => {
  try {
    const actor = await getPrintFormActor(req, true);
    if (!actor) return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });
    const id = String(req.params.id || "").trim().toUpperCase().slice(0, 80);
    const result = await db.query(
      `SELECT id,assigned_email,created_by,status,expires_at,used_at,attachment_name,attachment_mime,attachment_data,attachment_size
       FROM admin_print_forms WHERE id=$1`,
      [id]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "print_form_not_found", msg: "نموذج الطباعة غير موجود" });
    const form = result.rows[0];
    if (!actor.isManager && !(actor.canUseStamp && String(form.created_by || "").toLowerCase() === actor.email)) {
      if (form.assigned_email && form.assigned_email.toLowerCase() !== actor.email) {
        return res.status(403).json({ ok: false, error: "print_form_assigned_to_other", msg: "هذا النموذج مخصص لموظف آخر" });
      }
      if (form.status !== "printed" || Number(form.used_at) > 0 || Number(form.expires_at) <= Date.now()) {
        return res.status(409).json({ ok: false, error: "print_form_unavailable", msg: "المرفق متاح للنموذج المطبوع غير المنتهي فقط" });
      }
    }
    if (!form.attachment_data) return res.status(404).json({ ok: false, error: "attachment_not_found", msg: "لا يوجد مرفق لهذا النموذج" });
    res.json({
      ok: true,
      attachment: {
        name: form.attachment_name,
        mime: form.attachment_mime,
        size: Number(form.attachment_size) || 0,
        data: form.attachment_data,
      },
    });
  } catch (error) {
    console.error("admin print attachment fetch failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "print_attachment_fetch_failed", msg: "تعذر تحميل المرفق" });
  }
});

app.post("/api/admin/print-forms", async (req, res) => {
  try {
    const actor = await getPrintFormActor(req, false);
    if (!actor?.isManager) return res.status(403).json({ ok: false, error: "manager_required", msg: "إنشاء المستندات المختومة متاح للمدير فقط" });
    const title = String(req.body?.title || "").trim().slice(0, 180);
    const details = String(req.body?.details || "").trim().slice(0, 12000);
    const assignedEmail = String(req.body?.assignedEmail || "").trim().toLowerCase().slice(0, 254);
    const allowedTypes = ["letter", "announcement", "site_ad", "employee", "upload", "other"];
    const requestedType = String(req.body?.documentType || "other").trim().slice(0, 40);
    const documentType = allowedTypes.includes(requestedType) ? requestedType : "other";
    const recipient = String(req.body?.recipient || "").trim().slice(0, 250);
    const subject = String(req.body?.subject || "").trim().slice(0, 250);
    const documentLink = String(req.body?.link || "").trim().slice(0, 1000);
    if (documentLink) {
      try {
        const parsedLink = new URL(documentLink);
        if (!["http:", "https:"].includes(parsedLink.protocol)) throw new Error("invalid protocol");
      } catch {
        return res.status(400).json({ ok: false, error: "invalid_document_link", msg: "الرابط يجب أن يبدأ بـ http أو https" });
      }
    }
    const attachmentInput = req.body?.attachment && typeof req.body.attachment === "object" ? req.body.attachment : null;
    let attachmentName = "";
    let attachmentMime = "";
    let attachmentData = "";
    let attachmentSize = 0;
    if (attachmentInput?.data) {
      const dataUrl = String(attachmentInput.data);
      if (dataUrl.length > 7 * 1024 * 1024 + 256) {
        return res.status(400).json({ ok: false, error: "print_attachment_too_large", msg: "حجم المرفق الأقصى 5 ميجابايت" });
      }
      const match = /^data:(application\/pdf|application\/msword|application\/vnd\.openxmlformats-officedocument\.wordprocessingml\.document|image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
      if (!match) {
        return res.status(400).json({ ok: false, error: "invalid_print_attachment", msg: "المرفق يجب أن يكون PDF أو DOC أو DOCX أو صورة PNG أو JPG أو WEBP" });
      }
      const decoded = Buffer.from(match[2], "base64");
      if (!decoded.length || decoded.length > 5 * 1024 * 1024 || decoded.toString("base64") !== match[2]) {
        return res.status(400).json({ ok: false, error: "print_attachment_too_large", msg: "حجم المرفق الأقصى 5 ميجابايت" });
      }
      attachmentName = String(attachmentInput.name || "attachment").replace(/[\\/\u0000-\u001f\u007f]/g, "_").trim().slice(0, 200) || "attachment";
      attachmentMime = match[1];
      attachmentData = dataUrl;
      attachmentSize = decoded.length;
    }
    if (!title || !details) {
      return res.status(400).json({ ok: false, error: "print_form_fields_required", msg: "اكتب نص المستند أو تفاصيل الإجراء قبل إنشائه" });
    }
    const id = randomBytes(10).toString("hex").toUpperCase();
    const now = Date.now();
    const result = await db.query(
      `INSERT INTO admin_print_forms
       (id,title,assigned_email,details,created_by,created_at,status,document_type,recipient,subject,document_link,attachment_name,attachment_mime,attachment_data,attachment_size)
       VALUES ($1,$2,$3,$4,$5,$6,'draft',$7,$8,$9,$10,$11,$12,$13,$14)
       RETURNING *`,
      [id, title, assignedEmail, details, actor.email, now, documentType, recipient, subject, documentLink, attachmentName, attachmentMime, attachmentData, attachmentSize]
    );
    await auditLog("admin_print_form_created", actor.email, {
      printFormId: id,
      title,
      documentType,
      recipient,
      subject,
      documentLink,
      assignedEmail,
      attachmentName,
    });
    res.status(201).json({ ok: true, form: formatAdminPrintForm(result.rows[0]) });
  } catch (error) {
    console.error("admin print form create failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "print_form_create_failed", msg: "تعذر إنشاء نموذج الطباعة" });
  }
});

app.delete("/api/admin/print-forms/:id", async (req, res) => {
  try {
    const actor = await getPrintFormActor(req, false);
    if (!actor?.isManager) return res.status(403).json({ ok: false, error: "manager_required", msg: "إدارة مستندات الختم متاحة للمدير فقط" });
    const id = String(req.params.id || "").trim().toUpperCase().slice(0, 80);
    const existing = actor.isManager
      ? await db.query(
          "SELECT id,title,status,used_at,reserved_until FROM admin_print_forms WHERE id=$1",
          [id]
        )
      : await db.query(
          "SELECT id,title,status,used_at,reserved_until FROM admin_print_forms WHERE id=$1 AND LOWER(created_by)=LOWER($2)",
          [id, actor.email]
        );
    if (!existing.rowCount) return res.status(404).json({ ok: false, error: "print_form_not_found", msg: "المستند غير موجود" });
    const form = existing.rows[0];
    if (Number(form.used_at) > 0 || form.status === "used") {
      return res.status(409).json({ ok: false, error: "print_form_already_used", msg: "لا يمكن حذف مستند استُخدم لتنفيذ إجراء إداري" });
    }
    const deleted = await db.query(
      `DELETE FROM admin_print_forms
       WHERE id=$1 AND used_at=0 AND status<>'used' AND reserved_until<=$2
         AND ($3::boolean OR LOWER(created_by)=LOWER($4))
       RETURNING id`,
      [id, Date.now(), actor.isManager, actor.email]
    );
    if (!deleted.rowCount) {
      return res.status(409).json({ ok: false, error: "print_form_in_use", msg: "لا يمكن حذف المستند أثناء استخدامه" });
    }
    await auditLog("admin_print_form_deleted", actor.email, {
      printFormId: id,
      title: form.title,
      status: form.status,
    });
    res.json({ ok: true, deleted: true });
  } catch (error) {
    console.error("admin print form delete failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "print_form_delete_failed", msg: "تعذر حذف المستند" });
  }
});

app.patch("/api/admin/print-forms/:id/printed", async (req, res) => {
  try {
    const actor = await getPrintFormActor(req, false);
    if (!actor?.isManager) return res.status(403).json({ ok: false, error: "manager_required", msg: "تأكيد طباعة المستند متاح للمدير فقط" });
    const id = String(req.params.id || "").trim().toUpperCase().slice(0, 80);
    const now = Date.now();
    const result = await db.query(
      `UPDATE admin_print_forms
       SET status='printed', printed_at=$2, expires_at=$3
       WHERE id=$1 AND status='draft' AND ($4::boolean OR LOWER(created_by)=LOWER($5))
       RETURNING *`,
      [id, now, now + 24 * 60 * 60_000, actor.isManager, actor.email]
    );
    if (!result.rowCount) {
      const existing = actor.isManager
        ? await db.query("SELECT * FROM admin_print_forms WHERE id=$1", [id])
        : await db.query("SELECT * FROM admin_print_forms WHERE id=$1 AND LOWER(created_by)=LOWER($2)", [id, actor.email]);
      if (!existing.rowCount) return res.status(404).json({ ok: false, error: "print_form_not_found", msg: "نموذج الطباعة غير موجود" });
      if (existing.rows[0].status === "printed") {
        return res.json({ ok: true, form: formatAdminPrintForm(existing.rows[0]) });
      }
      return res.status(409).json({ ok: false, error: "print_form_unavailable", msg: "تعذر اعتماد هذا النموذج" });
    }
    await auditLog("admin_print_form_printed", actor.email, { printFormId: id });
    res.json({ ok: true, form: formatAdminPrintForm(result.rows[0]) });
  } catch (error) {
    console.error("admin print form confirmation failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "print_form_confirmation_failed", msg: "تعذر تأكيد الطباعة" });
  }
});

app.patch("/api/admin/print-forms/:id/approve", async (req, res) => {
  try {
    const actor = await getPrintFormActor(req, false);
    if (!actor?.isManager) {
      return res.status(403).json({ ok: false, error: "manager_required", msg: "اعتماد المستندات متاح للمدير فقط" });
    }
    const id = String(req.params.id || "").trim().toUpperCase().slice(0, 80);
    const now = Date.now();
    const result = await db.query(
      `UPDATE admin_print_forms
       SET approved_at=CASE WHEN approved_at=0 THEN $2 ELSE approved_at END
       WHERE id=$1
       RETURNING *`,
      [id, now]
    );
    if (!result.rowCount) {
      return res.status(404).json({ ok: false, error: "print_form_not_found", msg: "المستند غير موجود" });
    }
    const form = result.rows[0];
    await auditLog("admin_print_form_approved", actor.email, {
      printFormId: id,
      title: form.title,
      approvedAt: Number(form.approved_at) || now,
    });
    return res.json({ ok: true, form: formatAdminPrintForm(form) });
  } catch (error) {
    console.error("admin print form approval failed:", error?.message || error);
    return res.status(500).json({ ok: false, error: "print_form_approval_failed", msg: "تعذر اعتماد المستند وحفظه في الأرشيف" });
  }
});

app.post("/api/admin/print-forms/:id/activate", async (req, res) => {
  try {
    const actor = await getPrintFormActor(req, true);
    if (!actor) return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });
    const id = String(req.params.id || "").trim().toUpperCase().slice(0, 80);
    const result = await db.query(
      `SELECT id,assigned_email,status,expires_at,used_at
       FROM admin_print_forms WHERE id=$1`,
      [id]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "print_form_not_found", msg: "رقم النموذج غير موجود" });
    const form = result.rows[0];
    if (form.status !== "printed" || Number(form.used_at) > 0 || Number(form.expires_at) <= Date.now()) {
      return res.status(409).json({ ok: false, error: "print_form_unavailable", msg: "النموذج غير مطبوع أو منتهي أو مستخدم" });
    }
    if (form.assigned_email && form.assigned_email.toLowerCase() !== actor.email) {
      return res.status(403).json({ ok: false, error: "print_form_assigned_to_other", msg: "هذا النموذج مخصص لموظف آخر" });
    }
    res.json({ ok: true, printFormId: form.id });
  } catch (error) {
    console.error("admin print form activation failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "print_form_activation_failed", msg: "تعذر تفعيل النموذج" });
  }
});

function moderatorChatIsManager(user, email) {
  const normalized = String(email || user?.email || "").trim().toLowerCase();
  const configuredAdminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
  return !!(
    user?.is_admin || user?.isAdmin ||
    user?.is_super_admin || user?.isSuperAdmin ||
    (configuredAdminEmail && normalized === configuredAdminEmail)
  );
}

async function getModeratorChatActor(req) {
  const token = req.headers["x-session-token"];
  if (!token) return null;
  const user = await getSessionUser(token);
  if (!user || user.banned) return null;
  const email = String(user.email || "").trim();
  if (!email) return null;
  const isManager = moderatorChatIsManager(user, email);
  const isModerator = !!(user.is_moderator || user.isModerator);
  if (!isManager && !isModerator) return null;
  return { user, email, isManager, isModerator };
}

async function getModeratorChatPeer(actor, requestedEmail) {
  const email = String(requestedEmail || "").trim().toLowerCase().slice(0, 254);
  if (!email || !email.includes("@")) return null;
  const result = await db.query(
    `SELECT email,full_name,is_admin,is_super_admin,is_moderator,banned,deleted_at
     FROM users WHERE LOWER(email)=LOWER($1) LIMIT 1`,
    [email]
  );
  if (!result.rowCount) return null;
  const peer = result.rows[0];
  if (peer.banned || Number(peer.deleted_at) > 0) return null;
  const peerIsManager = moderatorChatIsManager(peer, peer.email);
  const peerIsModerator = !!peer.is_moderator && !peerIsManager;
  if (actor.isManager ? !peerIsModerator : !peerIsManager) return null;
  return peer;
}

function formatModeratorMessage(row) {
  return {
    id: row.id,
    senderEmail: row.sender_email,
    recipientEmail: row.recipient_email,
    message: row.message || "",
    attachmentName: row.attachment_name || "",
    attachmentMime: row.attachment_mime || "",
    attachmentSize: Number(row.attachment_size) || 0,
    createdAt: Number(row.created_at) || 0,
    readAt: Number(row.read_at) || 0,
  };
}

app.get("/api/moderator-chat/contacts", async (req, res) => {
  try {
    const actor = await getModeratorChatActor(req);
    if (!actor) return res.status(403).json({ ok: false, error: "forbidden", msg: "التواصل متاح للمدير والمشرفين فقط" });
    const adminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
    const result = actor.isManager
      ? await db.query(
          `SELECT u.email,u.full_name,
                  (SELECT COUNT(*) FROM moderator_messages m
                   WHERE m.sender_email=u.email AND m.recipient_email=$1 AND m.read_at=0) AS unread_count
           FROM users u
           WHERE u.is_moderator=TRUE AND COALESCE(u.is_admin,FALSE)=FALSE AND COALESCE(u.is_super_admin,FALSE)=FALSE
             AND COALESCE(u.banned,FALSE)=FALSE AND COALESCE(u.deleted_at,0)=0
           ORDER BY u.full_name,u.email`,
          [actor.email]
        )
      : await db.query(
          `SELECT u.email,u.full_name,
                  (SELECT COUNT(*) FROM moderator_messages m
                   WHERE m.sender_email=u.email AND m.recipient_email=$2 AND m.read_at=0) AS unread_count
           FROM users u
           WHERE (u.is_admin=TRUE OR u.is_super_admin=TRUE OR LOWER(u.email)=LOWER($1))
             AND COALESCE(u.banned,FALSE)=FALSE AND COALESCE(u.deleted_at,0)=0
           ORDER BY u.is_super_admin DESC,u.full_name,u.email`,
          [adminEmail, actor.email]
        );
    res.json({
      ok: true,
      contacts: result.rows.map((row) => ({
        email: row.email,
        name: row.full_name || row.email,
        unreadCount: Number(row.unread_count) || 0,
      })),
    });
  } catch (error) {
    console.error("moderator chat contacts failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "moderator_chat_contacts_failed", msg: "تعذر تحميل قائمة التواصل" });
  }
});

app.get("/api/moderator-chat/messages", async (req, res) => {
  try {
    const actor = await getModeratorChatActor(req);
    if (!actor) return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });
    const peer = await getModeratorChatPeer(actor, req.query.peer);
    if (!peer) return res.status(404).json({ ok: false, error: "chat_peer_not_found", msg: "جهة التواصل غير متاحة" });
    const now = Date.now();
    await db.query(
      `UPDATE moderator_messages SET read_at=$3
       WHERE sender_email=$2 AND recipient_email=$1 AND read_at=0`,
      [actor.email, peer.email, now]
    );
    const result = await db.query(
      `SELECT id,sender_email,recipient_email,message,attachment_name,attachment_mime,
              attachment_size,created_at,read_at
       FROM moderator_messages
       WHERE (sender_email=$1 AND recipient_email=$2)
          OR (sender_email=$2 AND recipient_email=$1)
       ORDER BY created_at ASC LIMIT 200`,
      [actor.email, peer.email]
    );
    res.json({ ok: true, messages: result.rows.map(formatModeratorMessage) });
  } catch (error) {
    console.error("moderator chat messages failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "moderator_chat_messages_failed", msg: "تعذر تحميل الرسائل" });
  }
});

app.post("/api/moderator-chat/messages", rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
}), async (req, res) => {
  try {
    const actor = await getModeratorChatActor(req);
    if (!actor) return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });
    const peer = await getModeratorChatPeer(actor, req.body?.peer);
    if (!peer) return res.status(404).json({ ok: false, error: "chat_peer_not_found", msg: "جهة التواصل غير متاحة" });
    const message = String(req.body?.message || "").trim().slice(0, 4000);
    const attachmentInput = req.body?.attachment && typeof req.body.attachment === "object" ? req.body.attachment : null;
    let attachmentName = "";
    let attachmentMime = "";
    let attachmentData = "";
    let attachmentSize = 0;
    if (attachmentInput?.data) {
      const dataUrl = String(attachmentInput.data);
      if (dataUrl.length > 11 * 1024 * 1024) {
        return res.status(400).json({ ok: false, error: "chat_attachment_too_large", msg: "الحد الأقصى للمرفق 8 ميجابايت" });
      }
      const match = /^data:([A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
      const allowedMimes = new Set([
        "application/pdf",
        "application/msword",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "application/vnd.ms-excel",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/vnd.ms-powerpoint",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "text/plain",
        "text/csv",
        "image/png",
        "image/jpeg",
        "image/webp",
      ]);
      if (!match || !allowedMimes.has(match[1])) {
        return res.status(400).json({ ok: false, error: "invalid_chat_attachment", msg: "نوع الملف غير مسموح" });
      }
      const decoded = Buffer.from(match[2], "base64");
      if (!decoded.length || decoded.length > 8 * 1024 * 1024 || decoded.toString("base64") !== match[2]) {
        return res.status(400).json({ ok: false, error: "chat_attachment_too_large", msg: "الحد الأقصى للمرفق 8 ميجابايت" });
      }
      attachmentName = String(attachmentInput.name || "مرفق")
        .replace(/[\\/\u0000-\u001f\u007f]/g, "_").trim().slice(0, 180) || "مرفق";
      attachmentMime = match[1];
      attachmentData = dataUrl;
      attachmentSize = decoded.length;
    }
    if (!message && !attachmentData) {
      return res.status(400).json({ ok: false, error: "empty_chat_message", msg: "اكتب رسالة أو أرفق ملفاً" });
    }
    const id = randomBytes(12).toString("hex");
    const createdAt = Date.now();
    const result = await db.query(
      `INSERT INTO moderator_messages
       (id,sender_email,recipient_email,message,attachment_name,attachment_mime,attachment_data,attachment_size,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id,sender_email,recipient_email,message,attachment_name,attachment_mime,attachment_size,created_at,read_at`,
      [id, actor.email, peer.email, message, attachmentName, attachmentMime, attachmentData, attachmentSize, createdAt]
    );
    res.status(201).json({ ok: true, message: formatModeratorMessage(result.rows[0]) });
  } catch (error) {
    console.error("moderator chat send failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "moderator_chat_send_failed", msg: "تعذر إرسال الرسالة" });
  }
});

app.get("/api/moderator-chat/messages/:id/attachment", async (req, res) => {
  try {
    const actor = await getModeratorChatActor(req);
    if (!actor) return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });
    const id = String(req.params.id || "").trim().slice(0, 80);
    const result = await db.query(
      `SELECT id,sender_email,recipient_email,attachment_name,attachment_mime,attachment_data,attachment_size
       FROM moderator_messages WHERE id=$1 AND attachment_data<>'' LIMIT 1`,
      [id]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "attachment_not_found", msg: "المرفق غير موجود" });
    const row = result.rows[0];
    if (row.sender_email !== actor.email && row.recipient_email !== actor.email) {
      return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });
    }
    res.json({
      ok: true,
      attachment: {
        name: row.attachment_name,
        mime: row.attachment_mime,
        size: Number(row.attachment_size) || 0,
        data: row.attachment_data,
      },
    });
  } catch (error) {
    console.error("moderator chat attachment failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "moderator_chat_attachment_failed", msg: "تعذر تحميل المرفق" });
  }
});

// يسجل أخطاء المتصفح لجميع المستخدمين، مع حد للحجم والمعدل ومن دون قبول هوية يرسلها العميل.
app.post("/api/errors/report", rateLimit({
  windowMs: 60_000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
}), async (req, res) => {
  const body = req.body || {};
  const allowedCategories = new Set(["connection", "database", "service", "timeout", "access", "unexpected"]);
  const allowedClientSources = new Set(["client-ui", "client-request", "client-network", "client-runtime", "client-rejection"]);
  const category = allowedCategories.has(String(body.category || "")) ? String(body.category) : "unexpected";
  const requestedSource = String(body.source || "client-ui");
  const source = allowedClientSources.has(requestedSource) ? requestedSource : "client-ui";
  const outcome = await recordApplicationError({
    req,
    category,
    message: String(body.message || "خطأ في واجهة الموقع").slice(0, 700),
    source,
    stack: String(body.stack || "").slice(0, 3000),
    path: String(body.requestPath || body.pagePath || "").split("?")[0].slice(0, 300),
    method: String(body.method || "").slice(0, 12),
    statusCode: Math.max(0, Number(body.statusCode) || 0),
  });
  res.status(202).json({
    ok: true,
    errorNumber: outcome.errorNumber,
    incidentId: outcome.id,
    persisted: outcome.persisted,
  });
});

app.get("/api/admin/errors", async (req, res) => {
  try {
    const admin = await getMonitoringAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });

    const conditions = [];
    const values = [];
    const requestedCode = String(req.query.code || "").trim();
    if (requestedCode) {
      if (!/^\d{1,6}$/.test(requestedCode)) {
        return res.status(400).json({ ok: false, msg: "رقم الخطأ غير صحيح" });
      }
      values.push(Number(requestedCode));
      conditions.push(`error_number = $${values.length}`);
    }
    const requestedStatus = String(req.query.status || "").trim();
    if (requestedStatus === "open" || requestedStatus === "resolved") {
      values.push(requestedStatus);
      conditions.push(`status = $${values.length}`);
    }
    const search = String(req.query.q || "").trim().slice(0, 100);
    if (search) {
      values.push(`%${search.replace(/[%_]/g, "\\$&")}%`);
      conditions.push(`(user_email ILIKE $${values.length} OR message ILIKE $${values.length} OR request_path ILIKE $${values.length})`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const requestedLimit = Number.parseInt(String(req.query.limit || "100"), 10);
    const limit = Number.isFinite(requestedLimit) ? Math.min(100, Math.max(1, requestedLimit)) : 100;
    values.push(limit);
    const result = await db.query(
      `SELECT id, error_number AS "errorNumber", category, message, source,
              user_email AS "userEmail", request_path AS path, http_method AS method,
              status_code AS "statusCode", stack, created_at AS "createdAt",
               last_seen AS "lastSeen", occurrences, status,
               resolution_note AS "resolutionNote", resolved_by AS "resolvedBy",
               resolved_at AS "resolvedAt"
       FROM app_errors ${where}
       ORDER BY last_seen DESC LIMIT $${values.length}`,
      values
    );
    const counts = await db.query(
      "SELECT COUNT(*)::INTEGER AS total, COUNT(*) FILTER (WHERE status='open')::INTEGER AS open FROM app_errors"
    );
    res.json({
      ok: true,
      errors: result.rows,
      total: Number(counts.rows[0]?.total) || 0,
      openCount: Number(counts.rows[0]?.open) || 0,
      monitor: {
        status: databaseWatchdogState,
        lastCheckAt: databaseWatchdogLastCheck,
        intervalSeconds: 30,
        connectedUsers: sseClients.size,
        queuedErrors: pendingApplicationErrors.length,
      },
    });
  } catch (error) {
    console.error("admin error monitor list failed:", error?.message || error);
    res.status(500).json({ ok: false, msg: "تعذر تحميل سجل الأخطاء" });
  }
});

app.patch("/api/admin/errors/:id/resolve", async (req, res) => {
  try {
    const admin = await getMonitoringAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });
    const id = String(req.params.id || "");
    if (!/^\d{1,18}$/.test(id)) return res.status(400).json({ ok: false, msg: "رقم السجل غير صحيح" });
    const resolutionNote = sanitizeMonitorText(req.body?.resolutionNote || "", 1000);
    const resolvedAt = Date.now();
    const updated = await db.query(
      `UPDATE app_errors
       SET status='resolved', resolution_note=$2, resolved_by=$3, resolved_at=$4
       WHERE id=$1
       RETURNING id, error_number AS "errorNumber", status,
                 resolution_note AS "resolutionNote", resolved_by AS "resolvedBy",
                 resolved_at AS "resolvedAt"`,
      [id, resolutionNote, String(admin.email || "").trim().toLowerCase().slice(0, 255), resolvedAt]
    );
    if (!updated.rowCount) return res.status(404).json({ ok: false, msg: "سجل الخطأ غير موجود" });
    await auditLog("application_error_resolved", admin.email, { errorId: id, hasResolutionNote: !!resolutionNote });
    res.json({ ok: true, error: updated.rows[0] });
  } catch (error) {
    console.error("admin error resolve failed:", error?.message || error);
    res.status(500).json({ ok: false, msg: "تعذر تحديث حالة الخطأ" });
  }
});

app.post("/api/admin/errors/users/:email/reset-service", async (req, res) => {
  try {
    const admin = await getMonitoringAdmin(req);
    if (!admin) return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });
    const email = String(req.params.email || "").trim().toLowerCase();
    if (email.length > 255 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ ok: false, msg: "البريد الإلكتروني غير صحيح" });
    }

    const reset = await db.query(
      `UPDATE users
       SET login_attempts=0, locked_until=0
       WHERE email=$1 AND deleted_at IS NULL AND banned=FALSE
         AND is_admin=FALSE AND is_super_admin=FALSE AND is_moderator=FALSE
       RETURNING email, full_name`,
      [email]
    );
    if (!reset.rowCount) {
      return res.status(404).json({ ok: false, msg: "لم يتم العثور على حساب طالب نشط بهذا البريد" });
    }

    for (const key of aiUsage.keys()) {
      if (String(key).toLowerCase() === email) aiUsage.delete(key);
    }
    invalidateSessionCache(email);
    const user = reset.rows[0];
    const resetMessage = "أعاد المشرف تهيئة الخدمات المؤقتة لحسابك. أُعيد تحميل الموقع لتطبيق الإصلاح.";
    await db.query(
      "INSERT INTO notifications (id, user_email, message, type, action_url, read, created_at) VALUES ($1,$2,$3,'success','',FALSE,$4)",
      [randomBytes(16).toString("hex"), email, resetMessage, Date.now()]
    );
    broadcastEvent({
      type: "service_reset",
      email,
      message: resetMessage,
      at: Date.now(),
    }, email);
    await auditLog("application_user_service_reset", admin.email, {
      userEmail: email,
      ip: getClientIp(req),
    });
    res.json({ ok: true, user: { email: user.email, fullName: user.full_name || "" } });
  } catch (error) {
    console.error("admin service reset failed:", error?.message || error);
    res.status(500).json({ ok: false, msg: "تعذر إعادة تهيئة خدمات الطالب" });
  }
});

app.get("/api/notifications", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    const requested = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requested) ? Math.min(50, Math.max(1, requested)) : 20;
    const result = await db.query(
      `SELECT id, message, type, action_url, read, created_at
       FROM notifications
       WHERE user_email = $1
         AND COALESCE(type, '') <> 'error'
         AND COALESCE(action_url, '') NOT LIKE 'aplus-errors:%'
       ORDER BY created_at DESC
       LIMIT $2`,
      [user.email, limit]
    );
    res.json({ ok: true, notifications: result.rows });
  } catch (error) {
    console.error("notifications list error:", error.message);
    res.status(500).json({ ok: false, msg: "تعذر تحميل الإشعارات" });
  }
});

app.patch("/api/notifications/read-all", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    await db.query(
      "UPDATE notifications SET read = TRUE WHERE user_email = $1 AND read = FALSE",
      [user.email]
    );
    res.json({ ok: true });
  } catch (error) {
    console.error("notifications read-all error:", error.message);
    res.status(500).json({ ok: false, msg: "تعذر تحديث الإشعارات" });
  }
});

app.delete("/api/notifications", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) {
      return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    }
    const result = await db.query(
      `DELETE FROM notifications
       WHERE user_email = $1
         AND COALESCE(type, '') <> 'error'
         AND COALESCE(action_url, '') NOT LIKE 'aplus-errors:%'`,
      [user.email]
    );
    res.json({ ok: true, deletedCount: Number(result.rowCount) || 0 });
  } catch (error) {
    console.error("notifications delete-all error:", error.message);
    res.status(500).json({ ok: false, msg: "تعذر مسح الإشعارات" });
  }
});

app.patch("/api/notifications/:id/read", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    const result = await db.query(
      "UPDATE notifications SET read = TRUE WHERE id = $1 AND user_email = $2 RETURNING id",
      [String(req.params.id || ""), user.email]
    );
    if (!result.rows.length) return res.status(404).json({ ok: false, msg: "الإشعار غير موجود" });
    res.json({ ok: true });
  } catch (error) {
    console.error("notifications read error:", error.message);
    res.status(500).json({ ok: false, msg: "تعذر تحديث الإشعار" });
  }
});

app.get("/api/academic/archive", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) {
      return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    }

    const type = String(req.query.type || "").trim().slice(0, 40) || null;
    const status = String(req.query.status || "active").trim().toLowerCase();
    if (status !== "active" && status !== "trash") {
      return res.status(400).json({ ok: false, error: "archive_status_invalid" });
    }

    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit)
      ? Math.min(100, Math.max(1, requestedLimit))
      : 50;
    const requestedOffset = Number.parseInt(req.query.offset, 10);
    const offset = Number.isFinite(requestedOffset)
      ? Math.min(10000000, Math.max(0, requestedOffset))
      : 0;
    const deletedCondition = status === "trash"
      ? "deleted_at IS NOT NULL"
      : "deleted_at IS NULL";

    const result = await db.query(
      `SELECT id,item_type,title,content,metadata,created_at,deleted_at
       FROM academic_archive
       WHERE user_email=$1
         AND ${deletedCondition}
         AND ($2::text IS NULL OR item_type=$2)
       ORDER BY created_at DESC,id DESC
       LIMIT $3 OFFSET $4`,
      [user.email, type, limit, offset]
    );
    res.json({
      ok: true,
      items: result.rows,
      hasMore: result.rows.length === limit,
      nextOffset: offset + result.rows.length
    });
  } catch (error) {
    console.error("academic archive list error:", error?.message || error);
    res.status(500).json({ ok: false, msg: "تعذر تحميل السجل الأكاديمي" });
  }
});

app.get("/api/academic/archive/:id", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) {
      return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    }
    const id = String(req.params.id || "").slice(0, 64);
    const result = await db.query(
      `SELECT id,item_type,title,content,rendered_html,metadata,created_at,deleted_at
       FROM academic_archive
       WHERE id=$1 AND user_email=$2
       LIMIT 1`,
      [id, user.email]
    );
    if (!result.rows.length) {
      return res.status(404).json({ ok: false, error: "archive_item_not_found" });
    }
    res.json({ ok: true, item: result.rows[0] });
  } catch (error) {
    console.error("academic archive item error:", error?.message || error);
    res.status(500).json({ ok: false, msg: "تعذر تحميل العنصر من السجل الأكاديمي" });
  }
});

app.post("/api/academic/archive", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) {
      return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    }
    const body = req.body || {};
    const allowedTypes = new Set([
      "summary", "explain", "quiz", "termquiz", "flashcards", "quickrev", "assignment",
      "presentation", "project", "research", "thesis", "osce", "image", "patient",
      "compare", "translate", "assistant", "diagnosis", "dosage", "tutor", "testme",
      "study", "mindmap", "nanda"
    ]);
    const itemType = String(body.type || "").trim().toLowerCase();
    const title = String(body.title || itemType)
      .replace(/\u0000/g, "")
      .trim()
      .slice(0, 200);
    const content = String(body.content || "")
      .replace(/\u0000/g, "")
      .slice(0, 250000);
    const renderedHtml = typeof body.renderedHtml === "string"
      ? body.renderedHtml.slice(0, 200000)
      : "";
    const metadata = body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
      ? body.metadata
      : {};

    if (!allowedTypes.has(itemType) || !title || (!content && !renderedHtml && !Object.keys(metadata).length)) {
      return res.status(400).json({ ok: false, error: "archive_item_invalid" });
    }
    if (Buffer.byteLength(JSON.stringify(metadata), "utf8") > 12000) {
      return res.status(413).json({ ok: false, error: "archive_metadata_too_large" });
    }

    const id = randomBytes(16).toString("hex");
    const createdAt = Date.now();
    await db.query(
      `INSERT INTO academic_archive
         (id,user_email,item_type,title,content,rendered_html,metadata,created_at,deleted_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,NULL)`,
      [id, user.email, itemType, title, content, renderedHtml, JSON.stringify(metadata), createdAt]
    );
    res.status(201).json({
      ok: true,
      item: { id, type: itemType, title, createdAt, deleted_at: null }
    });
  } catch (error) {
    console.error("academic archive save error:", error?.message || error);
    res.status(500).json({ ok: false, msg: "تعذر حفظ العنصر في السجل الأكاديمي" });
  }
});

app.post("/api/academic/archive/bulk", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) {
      return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    }

    const body = req.body || {};
    const action = String(body.action || "");
    const ids = Array.isArray(body.ids)
      ? Array.from(new Set(body.ids.map((id) => String(id || "").slice(0, 64)).filter(Boolean))).slice(0, 500)
      : [];
    let result;

    if (action === "trash_all") {
      result = await db.query(
        `UPDATE academic_archive
         SET deleted_at=$2
         WHERE user_email=$1 AND deleted_at IS NULL
         RETURNING id`,
        [user.email, Date.now()]
      );
    } else if (action === "purge_trash") {
      result = await db.query(
        `DELETE FROM academic_archive
         WHERE user_email=$1 AND deleted_at IS NOT NULL
         RETURNING id`,
        [user.email]
      );
    } else if (action === "purge_active") {
      result = await db.query(
        `DELETE FROM academic_archive
         WHERE user_email=$1 AND deleted_at IS NULL
         RETURNING id`,
        [user.email]
      );
    } else {
      if (!ids.length) {
        return res.status(400).json({ ok: false, error: "archive_ids_required" });
      }
      if (action === "trash") {
        result = await db.query(
          `UPDATE academic_archive
           SET deleted_at=COALESCE(deleted_at,$3)
           WHERE user_email=$1 AND id=ANY($2::text[]) AND deleted_at IS NULL
           RETURNING id`,
          [user.email, ids, Date.now()]
        );
      } else if (action === "restore") {
        result = await db.query(
          `UPDATE academic_archive
           SET deleted_at=NULL
           WHERE user_email=$1 AND id=ANY($2::text[]) AND deleted_at IS NOT NULL
           RETURNING id`,
          [user.email, ids]
        );
      } else if (action === "permanent") {
        result = await db.query(
          `DELETE FROM academic_archive
           WHERE user_email=$1 AND id=ANY($2::text[]) AND deleted_at IS NOT NULL
           RETURNING id`,
          [user.email, ids]
        );
      } else if (action === "permanent_active") {
        result = await db.query(
          `DELETE FROM academic_archive
           WHERE user_email=$1 AND id=ANY($2::text[]) AND deleted_at IS NULL
           RETURNING id`,
          [user.email, ids]
        );
      } else {
        return res.status(400).json({ ok: false, error: "archive_action_invalid" });
      }
    }

    res.json({ ok: true, affected: result.rowCount || 0 });
  } catch (error) {
    console.error("academic archive bulk action error:", error?.message || error);
    res.status(500).json({ ok: false, msg: "تعذر تنفيذ العملية على السجل الأكاديمي" });
  }
});

app.patch("/api/academic/archive/:id/restore", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) {
      return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    }
    const id = String(req.params.id || "").slice(0, 64);
    const result = await db.query(
      `UPDATE academic_archive
       SET deleted_at=NULL
       WHERE id=$1 AND user_email=$2
       RETURNING id`,
      [id, user.email]
    );
    if (!result.rowCount) {
      return res.status(404).json({ ok: false, error: "archive_item_not_found" });
    }
    res.json({ ok: true, restored: true });
  } catch (error) {
    console.error("academic archive restore error:", error?.message || error);
    res.status(500).json({ ok: false, msg: "تعذر استعادة العنصر إلى الأرشيف الأكاديمي" });
  }
});

app.delete("/api/academic/archive/:id/permanent", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) {
      return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    }
    const id = String(req.params.id || "").slice(0, 64);
    const result = await db.query(
      `DELETE FROM academic_archive
       WHERE id=$1 AND user_email=$2 AND deleted_at IS NOT NULL
       RETURNING id`,
      [id, user.email]
    );
    if (!result.rowCount) {
      return res.status(404).json({ ok: false, error: "archive_item_not_found_or_not_deleted" });
    }
    res.json({ ok: true });
  } catch (error) {
    console.error("academic archive permanent delete error:", error?.message || error);
    res.status(500).json({ ok: false, msg: "تعذر حذف العنصر نهائيًا" });
  }
});

app.delete("/api/academic/archive/:id", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) {
      return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    }
    const id = String(req.params.id || "").slice(0, 64);
    const result = await db.query(
      `UPDATE academic_archive
       SET deleted_at=COALESCE(deleted_at,$3)
       WHERE id=$1 AND user_email=$2
       RETURNING id`,
      [id, user.email, Date.now()]
    );
    if (!result.rowCount) {
      return res.status(404).json({ ok: false, error: "archive_item_not_found" });
    }
    res.json({ ok: true, deleted: true });
  } catch (error) {
    console.error("academic archive trash error:", error?.message || error);
    res.status(500).json({ ok: false, msg: "تعذر نقل العنصر إلى المحذوفات" });
  }
});

app.get("/ping", (_req, res) => res.send("pong"));

// ══════════════════════════════════════════════
// 7. SSE Stream — بث مباشر
// ══════════════════════════════════════════════
app.post("/api/stream-ticket", async (req, res) => {
  try {
    const token = String(req.headers["x-session-token"] || "");
    const user = token ? await getSessionUser(token) : null;
    if (!user || user.banned) return res.status(401).json({ ok: false, msg: "تسجيل الدخول مطلوب" });
    const ticket = randomBytes(24).toString("hex");
    const email = String(user.email || "").trim().toLowerCase();
    const configuredAdminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
    const isAdmin = !!(user.is_admin || user.is_super_admin || (configuredAdminEmail && email === configuredAdminEmail));
    const canViewStats = isAdmin || (
      (user.is_moderator || user.isModerator) &&
      sanitizePermissions(user.permissions).canViewStats === true
    );
    streamTickets.set(ticket, {
      email,
      isAdmin,
      canViewStats,
      expiresAt: Date.now() + 60_000,
    });
    res.json({ ok: true, ticket, expiresIn: 60 });
  } catch (error) {
    console.error("SSE ticket creation failed:", error?.message || error);
    res.status(500).json({ ok: false, msg: "تعذر فتح الاتصال المباشر" });
  }
});

app.get("/api/stream", async (req, res) => {
  const id = ++sseIdCounter;
  let userEmail = null;
  let isAdmin = false;
  let canViewStats = false;

  const ticket = String(req.query.ticket || "");
  const ticketData = ticket ? streamTickets.get(ticket) : null;
  if (ticketData && ticketData.expiresAt > Date.now()) {
    streamTickets.delete(ticket);
    userEmail = ticketData.email;
    isAdmin = ticketData.isAdmin;
    canViewStats = ticketData.canViewStats === true;
  } else {
    const token = req.headers["x-session-token"];
    if (token) {
      try {
        const u = await getSessionUser(token);
        userEmail = u?.email || null;
        const email = String(u?.email || "").trim().toLowerCase();
        const configuredAdminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
        isAdmin = !!(u && (u.is_admin || u.is_super_admin || (configuredAdminEmail && email === configuredAdminEmail)));
        canViewStats = isAdmin || (
          !!u && (u.is_moderator || u.isModerator) &&
          sanitizePermissions(u.permissions).canViewStats === true
        );
      } catch {}
    }
  }

  if (userEmail && !isAdmin) {
    try {
      const matchingUser = await db.query("SELECT is_admin,is_super_admin FROM users WHERE email=$1", [userEmail]);
      isAdmin = !!(matchingUser.rows[0]?.is_admin || matchingUser.rows[0]?.is_super_admin);
      if (isAdmin) canViewStats = true;
    } catch {}
  }

  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",        // Nginx: لا تُخزن مؤقتاً
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Headers": "*",
  });

  // لا تكشف أعداد الاتصالات أو معرفاتها للزوار غير المسجلين.
  const connectedData = userEmail
    ? { type: "connected", id, clients: sseClients.size + 1 }
    : { type: "connected" };
  res.write(`event: connected\ndata: ${JSON.stringify(connectedData)}\n\n`);

  res._email = userEmail;
  res._isAdmin = isAdmin;
  res._canViewStats = canViewStats;
  sseClients.set(id, res);

  req.on("close", () => {
    sseClients.delete(id);
  });
  req.on("error", () => {
    sseClients.delete(id);
  });
});

// ══════════════════════════════════════════════
// 8. Auth — تسجيل / دخول
// ══════════════════════════════════════════════


// إنشاء حساب موظف/مشرف من لوحة الإدارة — يتم الحفظ في قاعدة البيانات مباشرة
app.post("/api/auth/admin-create", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });

    const body = req.body || {};
    if (req.adminActorIsModerator &&
      (body.isModerator === false || !moderatorCanDelegate(req.adminActor, body.permissions))) {
      return res.status(403).json({ ok: false, error: "forbidden", msg: "لا يمكنك منح صلاحيات لا تملكها" });
    }
    const fullName = String(body.fullName || "").trim().slice(0, 120);
    const email = String(body.email || "").toLowerCase().trim();
    const password = String(body.password || "");
    const isModerator = body.isModerator !== false;
    const staffRole = isModerator ? String(body.staffRole || "moderator").trim() : "";
    const permissions = sanitizePermissions(body.permissions);
    const requestedEmployeeCode = String(body.employeeCode || "").trim();

    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ ok: false, msg: "صيغة البريد الإلكتروني غير صحيحة" });
    }
    if (isModerator && !["moderator", "deputy_manager"].includes(staffRole)) {
      return res.status(400).json({ ok: false, msg: "نوع الدور الإداري غير صحيح" });
    }
    if (req.adminActorIsModerator && staffRole === "deputy_manager") {
      return res.status(403).json({ ok: false, error: "forbidden", msg: "نائب المدير يعيّنه المدير الرئيسي فقط" });
    }
    if (password.length < 6) {
      return res.status(400).json({ ok: false, msg: "كلمة المرور 6 أحرف على الأقل" });
    }
    if (isModerator && requestedEmployeeCode && !/^\d{4}$/.test(requestedEmployeeCode)) {
      return res.status(400).json({ ok: false, msg: "رمز الموظف يجب أن يكون 4 أرقام فقط" });
    }

    const existing = await db.query("SELECT email, deleted_at FROM users WHERE email=$1", [email]);
    if (existing.rows.length && !existing.rows[0].deleted_at) {
      return res.status(409).json({ ok: false, exists: true, msg: "البريد الإلكتروني مسجل مسبقاً" });
    }
    let employeeCode = null;
    if (isModerator) {
      if (requestedEmployeeCode) {
        const owner = await db.query(
          "SELECT email FROM users WHERE employee_code=$1 AND email<>$2 LIMIT 1",
          [requestedEmployeeCode, email]
        );
        if (owner.rows.length) {
          return res.status(409).json({ ok: false, msg: "رمز الموظف مستخدم مسبقاً، اختر رمزاً آخر" });
        }
        employeeCode = requestedEmployeeCode;
      } else {
        employeeCode = await getUniqueEmployeeCode();
      }
    }

    const now = Date.now();
    let row;
    if (existing.rows.length) {
      const updated = await db.query(
        "UPDATE users SET full_name=$1, password_hash=$2, is_admin=FALSE, is_super_admin=FALSE, is_moderator=$3, staff_role=$4, permissions=$5, employee_code=$6, banned=FALSE, deleted_at=NULL, email_verified=TRUE, login_attempts=0, locked_until=0, last_seen=$7 WHERE email=$8 RETURNING *",
        [fullName || email.split("@")[0], hashPassword(password), isModerator, staffRole, JSON.stringify(permissions), employeeCode, now, email]
      );
      row = updated.rows[0];
    } else {
      const inserted = await db.query(
        "INSERT INTO users (email, full_name, password_hash, is_admin, is_super_admin, is_moderator, staff_role, permissions, employee_code, email_verified, created_at, last_seen) VALUES ($1,$2,$3,FALSE,FALSE,$4,$5,$6,$7,TRUE,$8,$8) RETURNING *",
        [email, fullName || email.split("@")[0], hashPassword(password), isModerator, staffRole, JSON.stringify(permissions), employeeCode, now]
      );
      row = inserted.rows[0];
    }

    invalidateSessionCache(email);
    await auditLog("admin_create_user", req.adminActor?.email || email, { email, isModerator, staffRole, permissions, ip: getClientIp(req) });
    broadcastEvent({ type: "users_updated" });
    res.status(existing.rows.length ? 200 : 201).json({ ok: true, created: !existing.rows.length, user: formatUser(row) });
  } catch (e) {
    console.error("admin-create error:", e.message);
    res.status(500).json({ ok: false, msg: "خطأ في الخادم" });
  }
});

app.post("/api/auth/register", async (req, res) => {
  try {
    await dbInitPromise;
    if (dbInitError) {
      return res.status(503).json({ ok: false, msg: "قاعدة البيانات غير جاهزة، أعد المحاولة بعد قليل" });
    }
    const { fullName, email, password, confirmEmail } = req.body;
    if (!email || !password)
      return res.json({ ok: false, msg: "البريد الإلكتروني وكلمة المرور مطلوبان" });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email))
      return res.json({ ok: false, msg: "صيغة البريد الإلكتروني غير صحيحة" });
    if (password.length < 6)
      return res.json({ ok: false, msg: "كلمة المرور 6 أحرف على الأقل" });
    if (confirmEmail !== true)
      return res.json({ ok: false, confirmationRequired: true, msg: "يرجى تأكيد صحة البريد الإلكتروني أولاً" });

    const norm = email.toLowerCase().trim();
    const ex = await db.query("SELECT email, deleted_at FROM users WHERE email=$1", [norm]);

    if (ex.rows.length > 0) {
      if (ex.rows[0].deleted_at) {
        await db.query(
          "UPDATE users SET deleted_at=NULL, full_name=$1, password_hash=$2, email_confirmed_by_user=TRUE, last_seen=$3 WHERE email=$4",
          [fullName || "", hashPassword(password), Date.now(), norm]
        );
        return res.json({ ok: true, msg: "تم إعادة تفعيل حسابك", reactivated: true });
      }
      return res.json({ ok: false, msg: "البريد الإلكتروني مسجل مسبقاً" });
    }

    await db.query(
      `INSERT INTO users (email, full_name, password_hash, email_confirmed_by_user, created_at, last_seen)
       VALUES ($1,$2,$3,TRUE,$4,$4)`,
      [norm, fullName?.trim() || "", hashPassword(password), Date.now()]
    );

    broadcastEvent({ type: "users_updated" });
    res.json({ ok: true, email: norm, emailConfirmedByUser: true, msg: "تم إنشاء الحساب بعد تأكيد صحة البريد" });
  } catch (e) {
    console.error("register error:", e.message);
    res.status(500).json({ ok: false, msg: "خطأ في الخادم" });
  }
});

app.post("/api/auth/login", async (req, res) => {
  try {
    // يمنع فشل الدخول أثناء استيقاظ Render أو قاعدة البيانات
    await dbInitPromise;
    if (dbInitError) {
      return res.status(503).json({ ok: false, msg: "قاعدة البيانات غير جاهزة، أعد المحاولة بعد قليل" });
    }
    const ip = getClientIp(req);

    // ❶ فحص حظر IP
    if (isIpBanned(ip)) {
      return res.status(429).json({ ok: false, msg: "تم تعليق دخولك مؤقتاً بسبب محاولات متكررة. حاول بعد 15 دقيقة." });
    }

    const { email, password } = req.body;
    if (!email || !password)
      return res.json({ ok: false, msg: "البريد الإلكتروني وكلمة المرور مطلوبان" });

    const norm = email.toLowerCase().trim();
    const rows = await db.query("SELECT * FROM users WHERE email=$1", [norm]);

    // ❷ إذا البريد غير موجود — سجّل IP فقط (لا نخبر المهاجم)
    if (!rows.rows.length) {
      recordIpFail(ip);
      return res.json({ ok: false, msg: "البريد الإلكتروني أو كلمة المرور غير صحيحة" });
    }

    const user = rows.rows[0];

    // ❸ فحوصات الحساب
    if (user.deleted_at) return res.json({ ok: false, msg: "هذا الحساب محذوف" });
    if (user.banned)     return res.json({ ok: false, msg: "هذا الحساب محظور من قِبل الإدارة" });

    // ❸٫٥ فحص تأكيد البريد الإلكتروني
    if (!user.email_verified && !user.email_confirmed_by_user && !user.is_admin && !user.is_super_admin) {
      return res.json({ ok: false, requiresVerification: true, email: norm, msg: "⚠️ يرجى تأكيد بريدك الإلكتروني أولاً — راجع صندوق الوارد" });
    }

    // ❹ فحص قفل الحساب
    const lockedUntil = Number(user.locked_until || 0);
    if (lockedUntil > Date.now()) {
      const mins = Math.ceil((lockedUntil - Date.now()) / 60_000);
      return res.json({ ok: false, msg: `🔒 الحساب مقفل بسبب محاولات فاشلة متكررة. انتظر ${mins} دقيقة.` });
    }

    // ❺ التحقق من كلمة المرور
    if (!verifyPassword(password, user.password_hash)) {
      const newAttempts = (Number(user.login_attempts || 0)) + 1;
      const shouldLock = newAttempts >= ACCOUNT_LOCK_ATTEMPTS;
      const lockUntil  = shouldLock ? Date.now() + ACCOUNT_LOCK_DURATION : 0;

      await db.query(
        "UPDATE users SET login_attempts=$1, locked_until=$2 WHERE email=$3",
        [newAttempts, lockUntil, norm]
      );
      invalidateSessionCache(norm);
      recordIpFail(ip);

      if (shouldLock) {
        console.warn(`🔒 حساب مقفل: ${norm} (${newAttempts} محاولة من IP: ${ip})`);
        return res.json({ ok: false, msg: `🔒 تم قفل الحساب لـ 15 دقيقة بعد ${newAttempts} محاولات فاشلة.` });
      }

      const remaining = ACCOUNT_LOCK_ATTEMPTS - newAttempts;
      return res.json({ ok: false, msg: `كلمة المرور غير صحيحة. ${remaining} محاولة متبقية قبل القفل.` });
    }

    const deviceClaim = await claimDeviceFingerprint(
      norm,
      req.body?.deviceFingerprint || req.headers["x-device-fingerprint"]
    );
    if (!deviceClaim.ok) {
      return res.status(deviceClaim.error === "missing" ? 428 : 403).json({
        ok: false,
        deviceLocked: true,
        msg: deviceClaim.error === "missing"
          ? "تعذر التحقق من الجهاز. أعد المحاولة من التطبيق."
          : "هذا الحساب مرتبط بجهاز آخر."
      });
    }
    user.device_fingerprint = deviceClaim.fingerprint;

    // ❻ تسجيل دخول ناجح — إعادة ضبط العداد
    await db.query(
      "UPDATE users SET login_attempts=0, locked_until=0, last_seen=$1 WHERE email=$2",
      [Date.now(), norm]
    );
    resetIpFails(ip);
    invalidateSessionCache(norm);

    const token = generateToken();
    await db.query(
      "INSERT INTO sessions (token, user_id, created_at, last_used) VALUES ($1,$2,$3,$3)",
      [token, norm, Date.now()]
    );

    res.json({ ok: true, token, user: formatUser(user) });
  } catch (e) {
    console.error("login error:", e.message);
    res.status(500).json({ ok: false, msg: "خطأ في الخادم" });
  }
});

// ══════════════════════════════════════════════
// تأكيد البريد الإلكتروني بالكود
// ══════════════════════════════════════════════
app.post("/api/auth/verify-email", async (req, res) => {
  try {
    const { email, code } = req.body;
    if (!email || !code) return res.json({ ok: false, msg: "البريد والكود مطلوبان" });
    const norm = email.toLowerCase().trim();
    const rows = await db.query(
      "SELECT * FROM email_verification_tokens WHERE token=$1 AND email=$2 AND used=FALSE",
      [String(code).trim(), norm]
    );
    if (!rows.rows.length) return res.json({ ok: false, msg: "❌ الكود غير صحيح" });
    if (Date.now() > rows.rows[0].expires_at)
      return res.json({ ok: false, msg: "❌ انتهت صلاحية الكود — اطلب كوداً جديداً" });

    await db.query("UPDATE users SET email_verified=TRUE WHERE email=$1", [norm]);
    await db.query("UPDATE email_verification_tokens SET used=TRUE WHERE token=$1", [String(code).trim()]);
    await activatePendingSallaOrders(norm);
    const deviceClaim = await claimDeviceFingerprint(
      norm,
      req.body?.deviceFingerprint || req.headers["x-device-fingerprint"]
    );
    if (!deviceClaim.ok) {
      return res.status(deviceClaim.error === "missing" ? 428 : 403).json({
        ok: false,
        deviceLocked: true,
        msg: deviceClaim.error === "missing"
          ? "تعذر التحقق من الجهاز. أعد المحاولة من التطبيق."
          : "هذا الحساب مرتبط بجهاز آخر."
      });
    }

    const token = generateToken();
    await db.query(
      "INSERT INTO sessions (token, user_id, created_at, last_used) VALUES ($1,$2,$3,$3)",
      [token, norm, Date.now()]
    );
    const userRow = await db.query("SELECT * FROM users WHERE email=$1", [norm]);
    console.log(`✅ تم تأكيد البريد: ${norm}`);
    res.json({ ok: true, token, user: formatUser(userRow.rows[0]) });
  } catch (e) {
    console.error("verify-email error:", e.message);
    res.status(500).json({ ok: false, msg: "خطأ في الخادم" });
  }
});

app.post("/api/auth/resend-verification", async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.json({ ok: false, msg: "البريد الإلكتروني مطلوب" });
    const norm = email.toLowerCase().trim();
    const uRow = await db.query("SELECT * FROM users WHERE email=$1 AND deleted_at IS NULL", [norm]);
    if (!uRow.rows.length) return res.json({ ok: false, msg: "البريد غير مسجل" });
    if (uRow.rows[0].email_verified) return res.json({ ok: false, msg: "البريد مؤكد مسبقاً" });

    const code   = String(Math.floor(100000 + Math.random() * 900000));
    const expiry = Date.now() + 15 * 60_000;
    await db.query("DELETE FROM email_verification_tokens WHERE email=$1", [norm]);
    await db.query(
      "INSERT INTO email_verification_tokens (token, email, expires_at, used, created_at) VALUES ($1,$2,$3,FALSE,$4)",
      [code, norm, expiry, Date.now()]
    );
    const emailSent = await sendVerificationEmail(norm, code, uRow.rows[0].full_name || "");
    if (!emailSent) {
      await db.query("DELETE FROM email_verification_tokens WHERE email=$1 AND token=$2", [norm, code]);
      return res.status(503).json({ ok: false, emailSent: false, msg: "تعذر إرسال الكود. تحقق الإدارة من إعدادات البريد." });
    }
    res.json({ ok: true, emailSent: true, msg: "تم إرسال كود جديد على بريدك" });
  } catch (e) {
    console.error("resend-verification error:", e.message);
    res.status(500).json({ ok: false, msg: "خطأ في الخادم" });
  }
});

app.get("/api/auth/me", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user || user.banned) return res.json({ ok: false });
    res.json({ ok: true, user: formatUser(user) });
  } catch { res.json({ ok: false }); }
});

// رمز الموظف — يُنشأ تلقائياً للحسابات القديمة التي لا تملك رمزاً
app.get("/api/auth/employee-code", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user) return res.status(401).json({ ok: false, msg: "غير مصرح" });
    if (!user.is_moderator || user.is_admin || user.is_super_admin) {
      return res.status(403).json({ ok: false, msg: "هذا الحساب ليس حساب موظف" });
    }
    if (user.employee_code) {
      return res.json({ ok: true, employeeCode: user.employee_code });
    }

    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        const code = generateEmployeeCode();
        const updated = await db.query(
          "UPDATE users SET employee_code=$1 WHERE email=$2 AND employee_code IS NULL RETURNING employee_code",
          [code, user.email]
        );
        if (updated.rows.length) {
          invalidateSessionCache(user.email);
          broadcastEvent({ type: "users_updated" });
          return res.json({ ok: true, employeeCode: updated.rows[0].employee_code });
        }
        const fresh = await db.query("SELECT employee_code FROM users WHERE email=$1", [user.email]);
        return res.json({ ok: true, employeeCode: fresh.rows[0]?.employee_code || null });
      } catch (e) {
        if (attempt === 4) throw e;
      }
    }
    res.status(500).json({ ok: false, msg: "تعذر إنشاء رمز الموظف" });
  } catch (e) {
    console.error("employee-code error:", e.message);
    res.status(500).json({ ok: false, msg: "خطأ في الخادم" });
  }
});

app.post("/api/auth/logout", async (req, res) => {
  try {
    const token = req.headers["x-session-token"];
    if (token) {
      sessionCache.delete(token);
      await db.query("DELETE FROM sessions WHERE token=$1", [token]);
    }
    res.json({ ok: true });
  } catch { res.json({ ok: true }); }
});

app.post("/api/auth/change-password", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user) return res.json({ ok: false, msg: "غير مصرح" });
    const { currentPassword, newPassword } = req.body;
    if (!verifyPassword(currentPassword, user.password_hash))
      return res.json({ ok: false, msg: "كلمة المرور الحالية غير صحيحة" });
    if (!newPassword || newPassword.length < 6)
      return res.json({ ok: false, msg: "كلمة المرور الجديدة قصيرة" });
    await db.query("UPDATE users SET password_hash=$1 WHERE email=$2",
      [hashPassword(newPassword), user.email]);
    invalidateSessionCache(user.email);
    res.json({ ok: true, msg: "تم تغيير كلمة المرور بنجاح" });
  } catch { res.status(500).json({ ok: false, msg: "خطأ في الخادم" }); }
});

// ══════════════════════════════════════════════
// استعادة كلمة المرور — طلب الرابط
// ══════════════════════════════════════════════
app.post("/api/auth/forgot-password", async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) return res.json({ ok: false, msg: "يرجى إدخال البريد الإلكتروني" });

    const norm = email.toLowerCase().trim();
    const rows = await db.query(
      "SELECT email, full_name, banned, deleted_at FROM users WHERE email=$1", [norm]
    );

    // دائماً أرسل رسالة إيجابية حتى لا يكشف عن وجود الإيميل
    if (!rows.rows.length || rows.rows[0].deleted_at || rows.rows[0].banned) {
      return res.json({ ok: true, msg: "إذا كان البريد مسجلاً، ستصلك رسالة قريباً" });
    }

    const user = rows.rows[0];

    // احذف أي توكنات قديمة لهذا الإيميل
    await db.query("DELETE FROM password_reset_tokens WHERE email=$1", [norm]);

    // أنشئ توكن جديد
    const token      = randomBytes(32).toString("hex");
    const expiresAt  = Date.now() + 60 * 60_000; // ساعة واحدة
    await db.query(
      "INSERT INTO password_reset_tokens (token, email, expires_at, used, created_at) VALUES ($1,$2,$3,FALSE,$4)",
      [token, norm, expiresAt, Date.now()]
    );

    // أرسل الإيميل
    const sent = await sendResetEmail(norm, token, user.full_name);
    if (!sent) {
      console.warn(`⚠️ فشل إرسال إيميل استعادة كلمة المرور إلى: ${norm}`);
    }

    // دائماً أرسل رسالة إيجابية — لا نكشف عن فشل الإرسال للمستخدم
    res.json({ ok: true, msg: "إذا كان البريد مسجلاً، ستصلك رسالة قريباً" });
  } catch (e) {
    console.error("forgot-password error:", e.message);
    res.status(500).json({ ok: false, msg: "خطأ في الخادم" });
  }
});

// ══════════════════════════════════════════════
// استعادة كلمة المرور — تعيين كلمة مرور جديدة
// ══════════════════════════════════════════════
app.post("/api/auth/reset-password", async (req, res) => {
  try {
    const { token, newPassword } = req.body;
    if (!token || !newPassword)
      return res.json({ ok: false, msg: "بيانات ناقصة" });

    if (newPassword.length < 6)
      return res.json({ ok: false, msg: "كلمة المرور يجب أن تكون 6 أحرف على الأقل" });

    // تحقق من التوكن
    const rows = await db.query(
      "SELECT * FROM password_reset_tokens WHERE token=$1 AND used=FALSE", [token]
    );
    if (!rows.rows.length)
      return res.json({ ok: false, msg: "رابط الاستعادة غير صالح أو منتهي" });

    const resetRow = rows.rows[0];
    if (Date.now() > resetRow.expires_at)
      return res.json({ ok: false, msg: "انتهت صلاحية رابط الاستعادة. أطلب رابطاً جديداً." });

    // حدّث كلمة المرور وألغِ التوكن
    await db.query("UPDATE users SET password_hash=$1, login_attempts=0, locked_until=0 WHERE email=$2",
      [hashPassword(newPassword), resetRow.email]
    );
    await db.query("UPDATE password_reset_tokens SET used=TRUE WHERE token=$1", [token]);

    // أنهِ جميع جلسات المستخدم (تسجيل خروج من كل الأجهزة)
    await db.query("DELETE FROM sessions WHERE user_id=$1", [resetRow.email]);
    invalidateSessionCache(resetRow.email);

    console.log(`✅ كلمة المرور أُعيدت لـ: ${resetRow.email}`);
    res.json({ ok: true, msg: "تم تغيير كلمة المرور بنجاح. يمكنك تسجيل الدخول الآن." });
  } catch (e) {
    console.error("reset-password error:", e.message);
    res.status(500).json({ ok: false, msg: "خطأ في الخادم" });
  }
});

// التحقق من صحة توكن الاستعادة (للواجهة)
app.get("/api/auth/reset-password/verify", async (req, res) => {
  try {
    const { token } = req.query;
    if (!token) return res.json({ ok: false, msg: "توكن مفقود" });
    const rows = await db.query(
      "SELECT email, expires_at FROM password_reset_tokens WHERE token=$1 AND used=FALSE", [token]
    );
    if (!rows.rows.length) return res.json({ ok: false, msg: "رابط غير صالح" });
    if (Date.now() > rows.rows[0].expires_at) return res.json({ ok: false, msg: "انتهت صلاحية الرابط" });
    res.json({ ok: true, email: rows.rows[0].email });
  } catch { res.json({ ok: false, msg: "خطأ في الخادم" }); }
});

app.patch("/api/auth/update", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user) return res.json({ ok: false });
    const { fullName, trialCounters, points, badges, usageCount, rank } = req.body;
    await db.query(
      `UPDATE users SET full_name=COALESCE($1,full_name), trial_counters=COALESCE($2,trial_counters),
       points=COALESCE($3,points), badges=COALESCE($4,badges), usage_count=COALESCE($5,usage_count),
       rank=COALESCE($6,rank) WHERE email=$7`,
      [fullName||null, trialCounters?JSON.stringify(trialCounters):null,
       points??null, badges?JSON.stringify(badges):null,
       usageCount??null, rank||null, user.email]
    );
    invalidateSessionCache(user.email);
    res.json({ ok: true });
  } catch { res.json({ ok: false }); }
});

// ══════════════════════════════════════════════
// 9. Codes — نظام الأكواد الكامل
// ══════════════════════════════════════════════
app.get("/api/codes/list", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const all = await db.query("SELECT * FROM codes ORDER BY created_at DESC");
    res.json(all.rows.map((c) => ({
      id: c.id, code: c.code, type: c.type,
      durationDays: c.duration_days,
      maxUses: c.max_uses, usedCount: c.used_count,
      usedBy: c.used_by || [], active: c.active,
      createdAt: c.created_at, expiresAt: c.expires_at,
      label: c.label || "",
    })));
  } catch { res.json([]); }
});

app.get("/api/codes/user-status", async (req, res) => {
  try {
    const { email, code } = req.query;
    if (!email) return res.json({ valid: false, reason: "no-email" });
    const uRows = await db.query("SELECT * FROM users WHERE email=$1", [email.toLowerCase()]);
    if (!uRows.rows.length) return res.json({ valid: false, reason: "no-user" });
    const u = uRows.rows[0];
    const now = Date.now();
    const expiry = Number(u.premium_expiry) || 0;
    if (!expiry || expiry < now)
      return res.json({ valid: false, reason: "expired", expiry });
    if (code) {
      const cRows = await db.query("SELECT active FROM codes WHERE code=$1", [code.trim().toUpperCase()]);
      if (!cRows.rows.length || !cRows.rows[0].active)
        return res.json({ valid: false, reason: "code-deleted" });
    }
    const daysLeft = Math.ceil((expiry - now) / 86_400_000);
    res.json({ valid: true, expiry, daysLeft });
  } catch { res.json({ valid: false, reason: "error" }); }
});

app.post("/api/codes/generate", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const { count = 1, type = "premium", durationDays, months = 1, maxUses = 1, expiresAt, label } = req.body;
    const actualDays = durationDays || Math.max(1, parseInt(months, 10) || 1) * 30;
    const generated = [];
    for (let i = 0; i < Math.min(count, 500); i++) {
      const code = "APLUS-" + randomBytes(4).toString("hex").toUpperCase();
      const id   = randomBytes(8).toString("hex");
      await db.query(
        `INSERT INTO codes (id,code,type,duration_days,max_uses,used_count,used_by,active,created_at,expires_at,label)
         VALUES ($1,$2,$3,$4,$5,0,'[]',TRUE,$6,$7,$8)`,
        [id, code, type, actualDays, maxUses, Date.now(), expiresAt || null, label || null]
      );
      generated.push(code);
    }
    broadcastEvent({ type: "codes_updated" });
    res.json({ ok: true, success: true, codes: generated });
  } catch (e) {
    console.error("generate codes error:", e.message);
    res.status(500).json({ error: "server error" });
  }
});

app.post("/api/codes/redeem", async (req, res) => {
  try {
    const verifiedUser = await getSessionUser(req.headers["x-session-token"]);
    if (!verifiedUser) return res.json({ ok: false, msg: "يجب تسجيل الدخول أولاً" });
    const { code } = req.body;
    if (!code) return res.json({ ok: false, msg: "أدخل الكود" });
    const normalizedCode = String(code).trim().toUpperCase();
    if (!normalizedCode) return res.json({ ok: false, msg: "أدخل الكود" });

    // قفل سجل المستخدم والكود داخل معاملة واحدة حتى لا يُستهلك الكود
    // أكثر من مرة بالتزامن، ولا تضيع إضافة مدة اشتراك متزامنة.
    const redemption = await withDbTransaction(async (client) => {
      const userResult = await client.query(
        "SELECT email, premium_expiry FROM users WHERE email=$1 AND deleted_at IS NULL FOR UPDATE",
        [verifiedUser.email]
      );
      if (!userResult.rows.length) {
        return { ok: false, msg: "يجب تسجيل الدخول أولاً" };
      }

      const codeResult = await client.query(
        "SELECT * FROM codes WHERE code=$1 FOR UPDATE",
        [normalizedCode]
      );
      if (!codeResult.rows.length) return { ok: false, msg: "الكود غير صحيح" };

      const c = codeResult.rows[0];
      if (!c.active) return { ok: false, msg: "الكود معطّل" };
      if (c.expires_at && Number(c.expires_at) < Date.now()) {
        return { ok: false, msg: "انتهت صلاحية الكود" };
      }

      const usedCount = Number(c.used_count) || 0;
      const maxUses = Number(c.max_uses) || 0;
      if (usedCount >= maxUses) {
        return { ok: false, msg: "الكود وصل الحد الأقصى للاستخدام" };
      }

      const currentUser = userResult.rows[0];
      const usedBy = Array.isArray(c.used_by) ? c.used_by : [];
      if (usedBy.includes(currentUser.email)) {
        return { ok: false, msg: "استخدمت هذا الكود من قبل" };
      }

      const durationDays = Number(c.duration_days);
      if (!Number.isFinite(durationDays) || durationDays <= 0) {
        return { ok: false, msg: "الكود غير صالح" };
      }

      const now = Date.now();
      const base = Math.max(Number(currentUser.premium_expiry) || 0, now);
      const newExpiry = base + durationDays * 86_400_000;
      const newUsedBy = [...usedBy, currentUser.email];

      await client.query(
        "UPDATE codes SET used_count=$1, used_by=$2 WHERE id=$3",
        [usedCount + 1, JSON.stringify(newUsedBy), c.id]
      );
      await client.query(
        "UPDATE users SET premium_expiry=$1, activation_code=$2 WHERE email=$3",
        [newExpiry, normalizedCode, currentUser.email]
      );

      return { ok: true, email: currentUser.email, newExpiry };
    });

    if (!redemption.ok) return res.json(redemption);
    invalidateSessionCache(redemption.email);

    // إشعارات فورية للجميع
    broadcastEvent({ type: "subscription_updated", email: redemption.email, premiumExpiry: redemption.newExpiry });
    broadcastEvent({ type: "users_updated" });
    broadcastEvent({ type: "codes_updated" });

    const daysLeft = Math.ceil((redemption.newExpiry - Date.now()) / 86_400_000);
    res.json({
      ok: true,
      msg: `🎉 تم تفعيل الاشتراك — ${daysLeft} يوم متبقي`,
      premiumExpiry: redemption.newExpiry,
      daysLeft
    });
  } catch (e) {
    console.error("redeem error:", e.message);
    res.status(500).json({ ok: false, msg: "خطأ في الخادم" });
  }
});

app.delete("/api/codes/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const val = decodeURIComponent(req.params.id);
    await db.query("DELETE FROM codes WHERE id=$1 OR code=$1", [val]);
    broadcastEvent({ type: "codes_updated" });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "server error" }); }
});

app.patch("/api/codes/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const updates = [], vals = [];
    let i = 1;
    if (req.body.active !== undefined) { updates.push(`active=$${i++}`); vals.push(req.body.active); }
    if (req.body.label  !== undefined) { updates.push(`label=$${i++}`);  vals.push(req.body.label); }
    if (updates.length) {
      vals.push(req.params.id);
      await db.query(`UPDATE codes SET ${updates.join(",")} WHERE id=$${i}`, vals);
    }
    broadcastEvent({ type: "codes_updated" });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "server error" }); }
});

// ══════════════════════════════════════════════
// 10. Ads — الإعلانات
// ══════════════════════════════════════════════
app.get("/api/ads/list", async (_req, res) => {
  try {
    const all = await db.query("SELECT * FROM ads ORDER BY created_at DESC");
    res.json(all.rows.map((a) => ({
      id: a.ad_id, title: a.title, text: a.ad_text, type: a.type,
      imageData: a.image_data, videoUrl: a.video_url, link: a.link,
      active: a.active, startDelay: a.start_delay, interval: a.interval_sec,
      autoDismiss: a.auto_dismiss, startTime: a.start_time, endTime: a.end_time,
    })));
  } catch { res.json([]); }
});

app.post("/api/ads", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const b   = req.body;
    const adId = b.id || randomBytes(8).toString("hex");
    const ex  = await db.query("SELECT ad_id FROM ads WHERE ad_id=$1", [adId]);
    if (ex.rows.length) {
      await db.query(
        `UPDATE ads SET title=$1,ad_text=$2,type=$3,image_data=$4,video_url=$5,link=$6,
         active=$7,start_delay=$8,interval_sec=$9,auto_dismiss=$10,start_time=$11,end_time=$12 WHERE ad_id=$13`,
        [b.title||null,b.text||null,b.type||"text",b.imageData||null,b.videoUrl||null,
         b.link||null,b.active!==false,b.startDelay||180,b.interval||600,
         b.autoDismiss||null,b.startTime||null,b.endTime||null,adId]
      );
    } else {
      await db.query(
        `INSERT INTO ads (ad_id,title,ad_text,type,image_data,video_url,link,active,start_delay,interval_sec,auto_dismiss,start_time,end_time,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [adId,b.title||null,b.text||null,b.type||"text",b.imageData||null,b.videoUrl||null,
         b.link||null,b.active!==false,b.startDelay||180,b.interval||600,
         b.autoDismiss||null,b.startTime||null,b.endTime||null,Date.now()]
      );
    }
    broadcastEvent({ type: "ads_updated" });
    res.json({ ok: true, id: adId });
  } catch { res.status(500).json({ error: "server error" }); }
});

app.delete("/api/ads/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    await db.query("DELETE FROM ads WHERE ad_id=$1", [req.params.id]);
    broadcastEvent({ type: "ads_updated" });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "server error" }); }
});

app.patch("/api/ads/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const updates = [], vals = [];
    let i = 1;
    if (req.body.active !== undefined) { updates.push(`active=$${i++}`);  vals.push(req.body.active); }
    if (req.body.title  !== undefined) { updates.push(`title=$${i++}`);   vals.push(req.body.title); }
    if (req.body.text   !== undefined) { updates.push(`ad_text=$${i++}`); vals.push(req.body.text); }
    if (updates.length) {
      vals.push(req.params.id);
      await db.query(`UPDATE ads SET ${updates.join(",")} WHERE ad_id=$${i}`, vals);
    }
    broadcastEvent({ type: "ads_updated" });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "server error" }); }
});

// ══════════════════════════════════════════════
// 11. Feedback — التقييمات
// ══════════════════════════════════════════════
app.get("/api/feedback/list", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const all = await db.query("SELECT * FROM feedback ORDER BY created_at DESC");
    res.json(all.rows.map((f) => ({
      id: f.feedback_id, userEmail: f.user_email, userName: f.user_name,
      message: f.message, type: f.type, rating: f.rating,
      createdAt: f.created_at, read: f.read,
    })));
  } catch { res.json([]); }
});

app.post("/api/feedback", async (req, res) => {
  try {
    const { message, type, rating, userName, userEmail } = req.body;
    if (!message) return res.json({ ok: false, msg: "الرسالة مطلوبة" });
    const id = randomBytes(8).toString("hex");
    await db.query(
      "INSERT INTO feedback (feedback_id,user_email,user_name,message,type,rating,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
      [id, userEmail||null, userName||null, message, type||"general", rating||null, Date.now()]
    );
    broadcastEvent({ type: "feedback_received", id });
    res.json({ ok: true });
  } catch { res.status(500).json({ ok: false }); }
});

app.patch("/api/feedback/:id/read", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    await db.query("UPDATE feedback SET read=TRUE WHERE feedback_id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch { res.status(500).json({ ok: false }); }
});

app.delete("/api/feedback/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    await db.query("DELETE FROM feedback WHERE feedback_id=$1", [req.params.id]);
    res.json({ ok: true });
  } catch { res.status(500).json({ ok: false }); }
});

// ══════════════════════════════════════════════
// 12. Settings — الإعدادات
// ══════════════════════════════════════════════
// إعدادات آمنة للواجهة العامة فقط — لا تُرجع مفاتيح API أو بيانات الإدارة.
const PUBLIC_SETTING_KEYS = new Set([
   "systemName", "primaryColor", "social_links", "sala_store_url", "salla_product_id",
  "adsEnabled", "servicesOrder", "deletedServices", "screenBanners", "socialFooterText",
  "svcSettings", "subscriptionPrice", "subscriptionOriginalPrice", "allowRegistration",
  "welcomeMessage", "allFree", "allFreeStamp", "motivationalQuotes"
]);

app.get("/api/public/settings", async (_req, res) => {
  try {
    const all = await db.query("SELECT key, value FROM settings");
    const result = {};
    for (const row of all.rows) {
      if (PUBLIC_SETTING_KEYS.has(row.key)) result[row.key] = row.value;
    }
    res.set("Cache-Control", "no-store");
    res.json(result);
  } catch {
    res.json({});
  }
});

function sallaProductIdFromUrl(value) {
  try {
    const url = new URL(String(value || ""), "https://salla.invalid");
    const queryId = url.searchParams.get("product_id") || url.searchParams.get("productId") || url.searchParams.get("id");
    if (queryId && /^\d+$/.test(queryId)) return queryId;
    const matches = url.pathname.match(/(?:^|\/)(\d+)(?=\/|$)/g) || [];
    return matches.length ? matches[matches.length - 1].replace(/\D/g, "") : "";
  } catch {
    return "";
  }
}

function sallaUrlPath(value) {
  try {
    return new URL(String(value || ""), "https://salla.invalid").pathname.toLowerCase().replace(/\/+$/, "");
  } catch {
    return "";
  }
}

function sallaOrderHasProduct(order, configuredUrl, configuredProductId = "") {
  const targetUrl = String(configuredUrl || "").trim();
  if (!targetUrl) return false;
  const targetId = String(configuredProductId || sallaProductIdFromUrl(targetUrl)).trim();
  const targetPath = sallaUrlPath(targetUrl);
  const items = Array.isArray(order?.items) ? order.items : Array.isArray(order?.data?.items) ? order.data.items : [];
  return items.some((item) => {
    const product = item?.product && typeof item.product === "object" ? item.product : {};
    const ids = [item?.product_id, item?.productId, product.id, product.product_id, product.productId]
      .filter((value) => value !== undefined && value !== null)
      .map(String);
    if (targetId && ids.includes(targetId)) return true;
    const urls = [item?.url, item?.product_url, item?.permalink, product.url, product.permalink, product.product_url]
      .filter((value) => typeof value === "string" && value.trim());
    return urls.some((value) => {
      const itemId = sallaProductIdFromUrl(value);
      if (targetId && itemId && targetId === itemId) return true;
      return !!targetPath && sallaUrlPath(value) === targetPath;
    });
  });
}

function sallaOrderIsPaid(order, payload) {
  if (order?.is_pending_payment === true || order?.payment?.is_pending === true) return false;
  const payment = order?.payment_status?.slug || order?.payment_status?.name ||
    order?.payment_status || order?.payment?.status?.slug || order?.payment?.status?.name ||
    order?.payment?.status || payload?.data?.payment_status || "";
  const paymentText = String(payment).toLowerCase();
  if (/refund|cancel|fail|pending|unpaid|غير مدفوع|ملغي|مسترد/.test(paymentText)) return false;
  if (/paid|success|complete|مدفوع|مكتمل/.test(paymentText)) return true;
  const statusText = [
    order?.status?.slug,
    order?.status?.name,
    typeof order?.status === "string" ? order.status : "",
    payload?.data?.status
  ].filter(Boolean).join(" ").toLowerCase();
  if (/refund|cancel|fail|pending|unpaid|قيد الانتظار|ملغي|مسترد/.test(statusText)) return false;
  return /paid|success|complete|مدفوع|مكتمل/.test(statusText);
}

async function finalizeSallaOrder(orderId, productKey) {
  const result = await withDbTransaction(async (client) => {
    const activationResult = await client.query(
      "SELECT * FROM salla_order_activations WHERE order_id=$1 AND product_key=$2 FOR UPDATE",
      [String(orderId), String(productKey)]
    );
    const activation = activationResult.rows[0];
    if (!activation || activation.status === "activated") return { status: activation?.status || "missing" };
    const userResult = await client.query(
      "SELECT * FROM users WHERE LOWER(email)=LOWER($1) AND deleted_at IS NULL FOR UPDATE",
      [activation.customer_email]
    );
    const user = userResult.rows[0];
    if (!user || (!user.email_verified && !user.is_admin && !user.is_super_admin)) return { status: "pending" };
    const now = Date.now();
    if (activation.product_type === "premium") {
      const code = "APLUS-" + randomBytes(6).toString("hex").toUpperCase();
      const expiry = Math.max(now, Number(user.premium_expiry) || 0) + 30 * 86_400_000;
      await client.query(
        `INSERT INTO codes (id,code,type,duration_days,max_uses,used_count,used_by,active,created_at,expires_at,label)
         VALUES ($1,$2,'premium',30,1,1,$3,TRUE,$4,$5,$6)`,
        [randomBytes(12).toString("hex"), code, JSON.stringify([user.email]), now, expiry, `Salla order ${String(orderId).slice(0, 80)}`]
      );
      await client.query(
        "UPDATE users SET premium_expiry=$1,activation_code=$2 WHERE email=$3",
        [expiry, code, user.email]
      );
      await client.query(
        `INSERT INTO notifications (id,user_email,message,type,created_at)
         VALUES ($1,$2,$3,'success',$4)`,
        [randomBytes(8).toString("hex"), user.email, "تم تفعيل اشتراكك تلقائياً بعد تأكيد طلب سلة.", now]
      );
      await client.query(
        `UPDATE salla_order_activations SET status='activated',activation_code=$1,activated_at=$2
         WHERE order_id=$3 AND product_key=$4`,
        [code, now, String(orderId), String(productKey)]
      );
      return { status: "activated", type: "premium", email: user.email, premiumExpiry: expiry, code };
    }
    if (activation.product_type === "tutor") {
      const tutorResult = await client.query("SELECT * FROM private_tutors WHERE id=$1 LIMIT 1", [activation.tutor_id]);
      if (!tutorResult.rows.length) return { status: "pending" };
      const tutor = tutorResult.rows[0];
      const plan = activation.plan === "month" ? "month" : "lesson";
      let expiresAt = 0;
      let lessonsRemaining = 0;
      if (plan === "month") {
        const current = await client.query(
          `SELECT COALESCE(MAX(expires_at),0) AS expires_at FROM private_tutor_payments
           WHERE tutor_id=$1 AND student_email=$2 AND plan='month' AND status='paid'`,
          [tutor.id, user.email.toLowerCase()]
        );
        expiresAt = Math.max(now, Number(current.rows[0]?.expires_at) || 0) + 30 * 86_400_000;
      } else {
        lessonsRemaining = Math.max(1, Number(activation.lessons) || 1);
        expiresAt = now + 90 * 86_400_000;
      }
      const transactionNo = `SALLA-${String(orderId).slice(0, 100)}-${String(productKey).replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80)}`;
      await client.query(
        `INSERT INTO private_tutor_payments
         (id,transaction_no,order_number,tutor_id,student_email,plan,amount,status,lessons_remaining,expires_at,paid_at,created_at)
         VALUES ($1,$2,$2,$3,$4,$5,$6,'paid',$7,$8,$9,$9)
         ON CONFLICT (transaction_no) DO NOTHING`,
        [randomBytes(12).toString("hex"), transactionNo, tutor.id, user.email.toLowerCase(), plan,
          Number(activation.amount) || 0, lessonsRemaining, expiresAt, now]
      );
      await client.query(
        `UPDATE salla_order_activations SET status='activated',activated_at=$1
         WHERE order_id=$2 AND product_key=$3`,
        [now, String(orderId), String(productKey)]
      );
      return { status: "activated", type: "tutor", email: user.email, tutorId: tutor.id };
    }
    return { status: "ignored" };
  });
  if (result.status === "activated") {
    invalidateSessionCache(result.email);
    if (result.type === "premium") {
      broadcastEvent({ type: "subscription_updated", email: result.email, premiumExpiry: result.premiumExpiry });
      broadcastEvent({ type: "users_updated" });
    } else {
      broadcastEvent({ type: "private_tutor_payment", tutorId: result.tutorId, email: result.email });
    }
  }
  return result;
}

async function activatePendingSallaOrders(email) {
  const normalizedEmail = String(email || "").trim().toLowerCase();
  if (!normalizedEmail) return;
  const pending = await db.query(
    "SELECT order_id,product_key FROM salla_order_activations WHERE LOWER(customer_email)=LOWER($1) AND status='pending' ORDER BY created_at ASC",
    [normalizedEmail]
  );
  for (const activation of pending.rows) {
    await finalizeSallaOrder(activation.order_id, activation.product_key);
  }
}

app.post("/api/webhooks/salla", async (req, res) => {
  try {
    await dbInitPromise;
    if (dbInitError) return res.status(503).json({ ok: false });
    const secret = String(process.env.SALLA_WEBHOOK_SECRET || "");
    const strategy = String(req.headers["x-salla-security-strategy"] || "signature").toLowerCase();
    const signature = String(req.headers["x-salla-signature"] || "").replace(/^sha256=/i, "").trim();
    if (!secret) return res.status(503).json({ ok: false, msg: "Salla webhook secret is not configured" });
    if (strategy !== "signature" || !signature || !/^[a-f0-9]{64}$/i.test(signature)) {
      return res.status(401).json({ ok: false });
    }
    const candidates = [];
    if (Buffer.isBuffer(req.rawBody)) candidates.push(req.rawBody);
    candidates.push(Buffer.from(JSON.stringify(req.body || {})));
    const received = Buffer.from(signature, "hex");
    const valid = candidates.some((body) => {
      const expected = createHmac("sha256", secret).update(body).digest();
      return expected.length === received.length && timingSafeEqual(expected, received);
    });
    if (!valid) return res.status(401).json({ ok: false });

    const payload = req.body || {};
    const event = String(payload.event || "").toLowerCase();
    if (!["order.payment.updated", "order.status.updated", "order.updated"].includes(event)) {
      return res.json({ ok: true, ignored: true });
    }
    const order = payload?.data?.order || payload?.data || payload?.order || payload;
    if (!sallaOrderIsPaid(order, payload)) return res.json({ ok: true, pending: true });
    const orderId = String(order.id || order.order_id || payload?.data?.order_id ||
      (event === "order.payment.updated" ? payload?.data?.id : "") || "").trim();
    const customerEmail = String(
      order?.customer?.email || order?.customer_email || order?.user?.email ||
      order?.email || payload?.data?.customer?.email || ""
    ).trim().toLowerCase();
    if (!orderId || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(customerEmail)) {
      return res.status(400).json({ ok: false, msg: "Order ID or customer email is missing" });
    }
    const totalValue = order?.amounts?.total?.amount ?? order?.amounts?.total?.value ??
      order?.amounts?.total ?? order?.total?.amount ?? order?.total_amount ?? 0;
    const amount = Number(String(totalValue).replace(/[^\d.-]/g, "")) || 0;
    const matches = [];
    const store = await db.query("SELECT value FROM settings WHERE key=$1", ["sala_store_url"]);
    const productIdSetting = await db.query("SELECT value FROM settings WHERE key=$1", ["salla_product_id"]);
    const storeUrl = typeof store.rows[0]?.value === "string" ? store.rows[0].value.trim() : "";
    const productId = String(productIdSetting.rows[0]?.value || "").trim();
    if (storeUrl && sallaOrderHasProduct(order, storeUrl, productId)) {
      matches.push({ productKey: "premium", productType: "premium", tutorId: null, plan: null, lessons: 0 });
    }
    const tutors = await db.query(
      "SELECT id,daily_salla_url,monthly_salla_url,package_salla_url,salla_url,package_lessons,lesson_price FROM private_tutors"
    );
    for (const tutor of tutors.rows) {
      const dailyUrl = String(tutor.daily_salla_url || "").trim();
      const monthlyUrl = String(tutor.monthly_salla_url || (!dailyUrl ? tutor.salla_url : "") || "").trim();
      const packageUrl = String(tutor.package_salla_url || "").trim();
      if (dailyUrl && sallaOrderHasProduct(order, dailyUrl)) {
        matches.push({ productKey: `tutor:${tutor.id}:lesson`, productType: "tutor", tutorId: tutor.id, plan: "lesson", lessons: 1 });
      }
      if (monthlyUrl && sallaOrderHasProduct(order, monthlyUrl)) {
        matches.push({ productKey: `tutor:${tutor.id}:month`, productType: "tutor", tutorId: tutor.id, plan: "month", lessons: 0 });
      }
      if (packageUrl && sallaOrderHasProduct(order, packageUrl)) {
        matches.push({ productKey: `tutor:${tutor.id}:package`, productType: "tutor", tutorId: tutor.id, plan: "lesson", lessons: Math.max(1, Number(tutor.package_lessons) || 10) });
      }
    }
    if (!matches.length) return res.json({ ok: true, ignored: true });
    for (const match of matches) {
      await db.query(
        `INSERT INTO salla_order_activations
         (order_id,product_key,customer_email,product_type,tutor_id,plan,lessons,amount,status,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'pending',$9)
         ON CONFLICT (order_id,product_key) DO NOTHING`,
        [orderId, match.productKey, customerEmail, match.productType, match.tutorId, match.plan, match.lessons, amount, Date.now()]
      );
      await finalizeSallaOrder(orderId, match.productKey);
    }
    return res.json({ ok: true, matched: matches.length });
  } catch (error) {
    console.error("Salla webhook:", error?.message || error);
    return res.status(500).json({ ok: false });
  }
});

app.get("/api/public/salla-checkout", async (_req, res) => {
  try {
    const result = await db.query("SELECT value FROM settings WHERE key=$1", ["sala_store_url"]);
    const configuredUrl = typeof result.rows[0]?.value === "string"
      ? result.rows[0].value.trim()
      : "";
    let checkoutUrl;
    try {
      checkoutUrl = new URL(configuredUrl);
    } catch {
      checkoutUrl = null;
    }
    if (!checkoutUrl || checkoutUrl.protocol !== "https:") {
      return res.status(404).type("text/plain").send("لم يتم ضبط رابط متجر سلة من لوحة التحكم.");
    }
    res.set("Cache-Control", "no-store");
    return res.redirect(302, checkoutUrl.href);
  } catch (error) {
    console.error("SALLA_CHECKOUT_REDIRECT:", error?.message || error);
    return res.status(503).type("text/plain").send("تعذر فتح متجر سلة.");
  }
});

app.post("/api/payment/salla/start", async (req, res) => {
  try {
    await dbInitPromise;
    if (dbInitError) return res.status(503).json({ ok: false, msg: "قاعدة البيانات غير جاهزة" });
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user) return res.status(401).json({ ok: false, msg: "سجّل الدخول أولاً" });
    const configured = await db.query("SELECT value FROM settings WHERE key=$1", ["sala_store_url"]);
    const storeUrl = typeof configured.rows[0]?.value === "string" ? configured.rows[0].value.trim() : "";
    let checkoutUrl;
    try { checkoutUrl = new URL(storeUrl); } catch { checkoutUrl = null; }
    if (!checkoutUrl || checkoutUrl.protocol !== "https:") {
      return res.status(400).json({ ok: false, msg: "لم يتم ضبط رابط منتج سلة من لوحة التحكم" });
    }
    const fingerprint = req.body?.deviceFingerprint || req.headers["x-device-fingerprint"];
    const claim = await claimDeviceFingerprint(user.email, fingerprint, true);
    if (!claim.ok) {
      return res.status(claim.error === "missing" ? 428 : 403).json({
        ok: false,
        deviceLocked: true,
        msg: claim.error === "missing" ? "تعذر التحقق من الجهاز" : "الحساب مرتبط بجهاز آخر"
      });
    }
    return res.json({ ok: true, url: checkoutUrl.href });
  } catch (error) {
    console.error("Salla checkout start:", error?.message || error);
    return res.status(500).json({ ok: false, msg: "تعذر بدء الشراء عبر سلة" });
  }
});

app.get("/api/settings", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const all = await db.query("SELECT * FROM settings");
    const result = {};
    for (const row of all.rows) result[row.key] = row.value;
    res.json(result);
  } catch { res.json({}); }
});

app.post("/api/settings", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const { key, value } = req.body;
    await db.query(
      "INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2",
      [key, JSON.stringify(value)]
    );
    if (key === "deviceLockEnabled") deviceLockSettingCache.expiresAt = 0;
    broadcastEvent({ type: "settings_updated", key, value });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "server error" }); }
});

app.put("/api/settings", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const body = req.body || {};
    const skip = ["adminKey"];
    for (const [k, v] of Object.entries(body)) {
      if (skip.includes(k)) continue;
      await db.query(
        "INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2",
        [k, JSON.stringify(v)]
      );
    }
    if (Object.prototype.hasOwnProperty.call(body, "deviceLockEnabled")) deviceLockSettingCache.expiresAt = 0;
    broadcastEvent({ type: "settings_updated" });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "server error" }); }
});

// تحديث سعر الاشتراك عبر مسار مخصص، مع اشتراط جلسة مدير كاملة.
// هذا المسار لا يغيّر آلية اعتماد النماذج لبقية الإجراءات الإدارية.
app.put("/api/settings/subscription-price", async (req, res) => {
  try {
    const authorized = await isAdminRequest(req);
    if (!authorized || req.adminActorIsModerator || !req.adminActor) {
      return res.status(403).json({ ok: false, error: "forbidden" });
    }

    const price = Number(req.body?.subscriptionPrice);
    let originalPrice;
    if (req.body?.subscriptionOriginalPrice === undefined) {
      const savedOriginal = await db.query(
        "SELECT value FROM settings WHERE key=$1 LIMIT 1",
        ["subscriptionOriginalPrice"]
      );
      const existingOriginal = Number(savedOriginal.rows[0]?.value);
      originalPrice = Number.isFinite(existingOriginal) && existingOriginal >= 1
        ? existingOriginal
        : 75;
    } else {
      originalPrice = Number(req.body.subscriptionOriginalPrice);
    }
    if (
      !Number.isFinite(price) || price < 1 || price > 9999 ||
      !Number.isFinite(originalPrice) || originalPrice < 1 || originalPrice > 9999
    ) {
      return res.status(400).json({ ok: false, error: "invalid_subscription_prices" });
    }

    const subscriptionPrice = Math.round(price * 100) / 100;
    const subscriptionOriginalPrice = Math.round(originalPrice * 100) / 100;
    await db.query(
      `INSERT INTO settings (key,value)
       VALUES ($1,$2),($3,$4)
       ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value`,
      [
        "subscriptionPrice",
        JSON.stringify(subscriptionPrice),
        "subscriptionOriginalPrice",
        JSON.stringify(subscriptionOriginalPrice),
      ]
    );
    broadcastEvent({ type: "settings_updated", key: "subscriptionPrice", value: subscriptionPrice });
    broadcastEvent({ type: "settings_updated", key: "subscriptionOriginalPrice", value: subscriptionOriginalPrice });
    res.set("Cache-Control", "no-store");
    return res.json({ ok: true, subscriptionPrice, subscriptionOriginalPrice });
  } catch (error) {
    console.error("subscription price update failed:", error?.message || error);
    return res.status(500).json({ ok: false, error: "subscription_price_update_failed" });
  }
});

// ══════════════════════════════════════════════
// 13. User Settings
// ══════════════════════════════════════════════
app.get("/api/user/settings", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user) return res.json({ ok: false, settings: {} });
    const row = await db.query("SELECT settings FROM user_settings WHERE user_email=$1", [user.email]);
    res.json({ ok: true, settings: row.rows[0]?.settings || {} });
  } catch { res.json({ ok: false, settings: {} }); }
});

app.post("/api/user/settings", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user) return res.json({ ok: false });
    const { settings } = req.body;
    await db.query(
      `INSERT INTO user_settings (user_email, settings, updated_at) VALUES ($1,$2,$3)
       ON CONFLICT (user_email) DO UPDATE SET settings=$2, updated_at=$3`,
      [user.email, JSON.stringify(settings || {}), Date.now()]
    );
    res.json({ ok: true });
  } catch { res.json({ ok: false }); }
});

// يستهلك استخداماً مجانياً واحداً لكل حساب وخدمة، مع حفظ ذري في قاعدة البيانات.
app.post("/api/services/use", async (req, res) => {
  try {
    const sessionUser = await getSessionUser(req.headers["x-session-token"]);
    if (!sessionUser || sessionUser.banned) {
      return res.status(401).json({ ok: false, allowed: false, msg: "تسجيل الدخول مطلوب" });
    }

    const aliases = { diagnosis: "patient", nanda: "patient", mindmap: "explain", testme: "quiz", dicttest: "dict" };
    const requestedId = String(req.body?.serviceId || "").trim();
    const serviceId = aliases[requestedId] || requestedId;
    if (!/^[a-z0-9-]{1,60}$/i.test(serviceId)) {
      return res.status(400).json({ ok: false, allowed: false, msg: "معرّف الخدمة غير صالح" });
    }

    const result = await withDbTransaction(async (client) => {
      const userResult = await client.query(
        `SELECT email, premium_expiry, is_admin, is_super_admin, is_moderator,
                banned, trial_counters
         FROM users
         WHERE email=$1 AND deleted_at IS NULL
         FOR UPDATE`,
        [sessionUser.email]
      );
      if (!userResult.rows.length || userResult.rows[0].banned) {
        return { httpStatus: 401, ok: false, allowed: false, msg: "تسجيل الدخول مطلوب" };
      }

      const account = userResult.rows[0];
      const configuredAdminEmail = String(process.env.ADMIN_EMAIL || "").trim().toLowerCase();
      const isAdmin = !!(
        account.is_admin ||
        account.is_super_admin ||
        account.is_moderator ||
        (configuredAdminEmail && String(account.email).toLowerCase() === configuredAdminEmail)
      );
      if (isAdmin || Number(account.premium_expiry) > Date.now()) {
        return { ok: true, allowed: true, unlimited: true, used: 0, limit: 0, remaining: null };
      }

      const settingsResult = await client.query(
        "SELECT value FROM settings WHERE key=$1 LIMIT 1",
        ["servicesOrder"]
      );
      const order = Array.isArray(settingsResult.rows[0]?.value)
        ? settingsResult.rows[0].value
        : [];
      const service = order.find((item) => item && item.id === serviceId);
      if (!service) {
        return { httpStatus: 409, ok: false, allowed: false, msg: "تعذّر تحميل إعدادات الخدمة" };
      }
      if (service.locked === true) {
        return {
          ok: true,
          allowed: false,
          requiresSubscription: true,
          reason: "locked",
          used: 0,
          limit: 0,
          remaining: 0
        };
      }

      const configuredLimit = Number(service.freeUsesPerAccount);
      const limit = Number.isInteger(configuredLimit)
        ? Math.max(0, Math.min(1000, configuredLimit))
        : 0;
      const rawCounters = account.trial_counters;
      const counters = rawCounters && typeof rawCounters === "object" && !Array.isArray(rawCounters)
        ? { ...rawCounters }
        : {};
      const used = Math.max(0, Number(counters[serviceId]) || 0);

      if (limit === 0) {
        return { ok: true, allowed: true, unlimited: true, used, limit: 0, remaining: null };
      }
      if (used >= limit) {
        return {
          ok: true,
          allowed: false,
          requiresSubscription: true,
          reason: "free_limit_reached",
          used,
          limit,
          remaining: 0
        };
      }

      const nextUsed = used + 1;
      counters[serviceId] = nextUsed;
      await client.query(
        "UPDATE users SET trial_counters=$1::jsonb WHERE email=$2",
        [JSON.stringify(counters), account.email]
      );
      return {
        ok: true,
        allowed: true,
        used: nextUsed,
        limit,
        remaining: Math.max(0, limit - nextUsed),
        counted: true
      };
    });

    if (result.httpStatus) {
      const status = result.httpStatus;
      delete result.httpStatus;
      return res.status(status).json(result);
    }
    if (result.counted) invalidateSessionCache(sessionUser.email);
    return res.json(result);
  } catch (error) {
    console.error("service usage limit error:", error?.message || error);
    return res.status(500).json({
      ok: false,
      allowed: false,
      msg: "تعذّر التحقق من حد الاستخدام"
    });
  }
});

// ══════════════════════════════════════════════
// 14. Users Management — إدارة المستخدمين
// ══════════════════════════════════════════════


// تعديل المستخدم من لوحة الإدارة — المسار الموحد الذي تستخدمه الواجهة
app.patch("/api/users/:email", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden", msg: "غير مصرح" });

    const email = decodeURIComponent(req.params.email || "").toLowerCase().trim();
    if (!email) return res.status(400).json({ ok: false, msg: "البريد الإلكتروني مطلوب" });

    const found = await db.query("SELECT * FROM users WHERE email=$1 AND deleted_at IS NULL", [email]);
    if (!found.rows.length) return res.status(404).json({ ok: false, msg: "المستخدم غير موجود" });

    const body = req.body || {};
    if (req.adminActorIsModerator) {
      const target = found.rows[0];
      if (target.is_admin || target.is_super_admin || body.isAdmin === true) {
        return res.status(403).json({ ok: false, error: "forbidden", msg: "لا يمكن تعديل حساب مدير" });
      }
      if (body.permissions !== undefined && !moderatorCanDelegate(req.adminActor, body.permissions)) {
        return res.status(403).json({ ok: false, error: "forbidden", msg: "لا يمكنك منح صلاحيات لا تملكها" });
      }
      if (body.staffRole === "deputy_manager") {
        const actorIsDeputy = String(req.adminActor.staff_role || "") === "deputy_manager";
        const targetIsDeputy = String(found.rows[0].staff_role || "") === "deputy_manager";
        if (!actorIsDeputy || !targetIsDeputy) {
          return res.status(403).json({ ok: false, error: "forbidden", msg: "نائب المدير يعيّنه المدير الرئيسي فقط" });
        }
      }
    }
    const setParts = [];
    const values = [];
    const add = (column, value) => {
      setParts.push(column + "=$" + (values.length + 1));
      values.push(value);
    };

    if (typeof body.fullName !== "undefined") add("full_name", String(body.fullName || "").trim().slice(0, 120));
    if (typeof body.isModerator !== "undefined") add("is_moderator", body.isModerator === true);
    if (body.isModerator === false) {
      add("staff_role", "");
    } else if (typeof body.staffRole !== "undefined") {
      const staffRole = String(body.staffRole || "").trim();
      if (staffRole && !["moderator", "deputy_manager"].includes(staffRole)) {
        return res.status(400).json({ ok: false, msg: "نوع الدور الإداري غير صحيح" });
      }
      add("staff_role", staffRole);
    } else if (body.isModerator === true) {
      add("staff_role", "moderator");
    }
    if (typeof body.isAdmin !== "undefined") add("is_admin", body.isAdmin === true);
    if (typeof body.permissions !== "undefined") add("permissions", JSON.stringify(sanitizePermissions(body.permissions)));
    if (typeof body.banned !== "undefined") add("banned", body.banned === true);
    if (typeof body.emailVerified !== "undefined") add("email_verified", body.emailVerified === true);
    if (typeof body.premiumExpiry !== "undefined") {
      const expiry = Number(body.premiumExpiry);
      if (!Number.isFinite(expiry) || expiry < 0) return res.status(400).json({ ok: false, msg: "قيمة الاشتراك غير صحيحة" });
      add("premium_expiry", Math.trunc(expiry));
    }
    if (typeof body.activationCode !== "undefined") add("activation_code", body.activationCode ? String(body.activationCode).slice(0, 200) : null);
    if (typeof body.deviceFingerprint !== "undefined") {
      if (body.deviceFingerprint === null || body.deviceFingerprint === "") {
        add("device_fingerprint", null);
      } else {
        const fingerprint = normalizeDeviceFingerprint(body.deviceFingerprint);
        if (!fingerprint) return res.status(400).json({ ok: false, msg: "بصمة الجهاز غير صحيحة" });
        add("device_fingerprint", fingerprint);
      }
    }
    if (typeof body.employeeCode !== "undefined") {
      const employeeCode = String(body.employeeCode || "").trim();
      if (!/^\d{4}$/.test(employeeCode)) {
        return res.status(400).json({ ok: false, msg: "رمز الموظف يجب أن يكون 4 أرقام فقط" });
      }
      const owner = await db.query(
        "SELECT email FROM users WHERE employee_code=$1 AND email<>$2 LIMIT 1",
        [employeeCode, email]
      );
      if (owner.rows.length) {
        return res.status(409).json({ ok: false, msg: "رمز الموظف مستخدم مسبقاً، اختر رمزاً آخر" });
      }
      add("employee_code", employeeCode);
    }
    if (typeof body.password !== "undefined" && String(body.password).length > 0) {
      const password = String(body.password);
      if (password.length < 6) return res.status(400).json({ ok: false, msg: "كلمة المرور 6 أحرف على الأقل" });
      add("password_hash", hashPassword(password));
      add("login_attempts", 0);
      add("locked_until", 0);
    }

    // حساب الموظف الذي يُرقّى إدارياً لا يتوقف على تأكيد البريد
    if (body.isModerator === true && typeof body.emailVerified === "undefined") add("email_verified", true);
    if (body.isModerator === false && typeof body.permissions === "undefined") add("permissions", JSON.stringify({}));

    if (!setParts.length) return res.status(400).json({ ok: false, msg: "لا توجد تغييرات" });

    values.push(email);
    const updated = await db.query(
      "UPDATE users SET " + setParts.join(", ") + " WHERE email=$" + values.length + " AND deleted_at IS NULL RETURNING *",
      values
    );
    if (!updated.rows.length) return res.status(404).json({ ok: false, msg: "المستخدم غير موجود" });

    invalidateSessionCache(email);
    await auditLog("admin_update_user", req.adminActor?.email || email, {
      email,
      fields: setParts.map((part) => part.split("=")[0]),
      staffRole: updated.rows[0].staff_role || "",
      ip: getClientIp(req)
    });
    broadcastEvent({ type: "users_updated" });
    if (typeof body.premiumExpiry !== "undefined") {
      broadcastEvent({ type: "subscription_updated", email, premiumExpiry: Number(body.premiumExpiry) || 0 });
    }
    res.json({ ok: true, user: formatUser(updated.rows[0]) });
  } catch (e) {
    console.error("admin user update error:", e.message);
    res.status(500).json({ ok: false, error: "server_error", msg: "خطأ في الخادم" });
  }
});
app.get("/api/users/list", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const all = await db.query(
      "SELECT * FROM users WHERE deleted_at IS NULL ORDER BY created_at DESC"
    );
    res.json(all.rows.map(formatUser));
  } catch { res.json([]); }
});

app.patch("/api/users/:email/ban", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const { banned } = req.body;
    const email = decodeURIComponent(req.params.email);
    await db.query("UPDATE users SET banned=$1 WHERE email=$2", [!!banned, email]);
    invalidateSessionCache(email);
    broadcastEvent({ type: "users_updated" });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "server error" }); }
});

// رفع قفل Brute Force عن حساب (إدارة فقط)
app.patch("/api/users/:email/unlock", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const email = decodeURIComponent(req.params.email);
    await db.query(
      "UPDATE users SET login_attempts=0, locked_until=0 WHERE email=$1",
      [email]
    );
    invalidateSessionCache(email);
    console.log(`🔓 رُفع قفل الحساب: ${email}`);
    broadcastEvent({ type: "users_updated" });
    res.json({ ok: true, msg: "تم رفع القفل عن الحساب" });
  } catch { res.status(500).json({ error: "server error" }); }
});

app.patch("/api/users/:email/role", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const { isAdmin, isModerator } = req.body;
    const email = decodeURIComponent(req.params.email);
    if (req.adminActorIsModerator) {
      const target = await db.query("SELECT is_admin,is_super_admin FROM users WHERE email=$1 AND deleted_at IS NULL", [email]);
      if (!target.rows.length) return res.status(404).json({ error: "user_not_found" });
      if (isAdmin === true || target.rows[0].is_admin || target.rows[0].is_super_admin) {
        return res.status(403).json({ ok: false, error: "forbidden", msg: "لا يمكن منح أو تعديل صلاحية مدير" });
      }
      if (isModerator === false) {
        return res.status(403).json({ ok: false, error: "forbidden", msg: "لا يمكن إزالة دور المشرف" });
      }
    }
    await db.query(
      "UPDATE users SET is_admin=$1, is_moderator=$2, staff_role=CASE WHEN $2 THEN COALESCE(NULLIF(staff_role,''),'moderator') ELSE '' END WHERE email=$3",
      [!!isAdmin, !!isModerator, email]
    );
    invalidateSessionCache(email);
    broadcastEvent({ type: "users_updated" });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "server error" }); }
});

app.patch("/api/users/:email/premium", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const email    = decodeURIComponent(req.params.email);
    const { premiumExpiry, activationCode } = req.body;
    await db.query(
      "UPDATE users SET premium_expiry=$1, activation_code=$2 WHERE email=$3",
      [premiumExpiry || 0, activationCode || null, email]
    );
    invalidateSessionCache(email);
    broadcastEvent({ type: "subscription_updated", email, premiumExpiry: premiumExpiry || 0 });
    broadcastEvent({ type: "users_updated" });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "server error" }); }
});

// 📚 Study reward endpoint — تفعيل اشتراك 3 أشهر مجاناً عند إكمال 200 مهمة دراسية
// Secured: requires valid session token + one-time per user (study_rewarded flag)
app.post("/api/users/study-reward", async (req, res) => {
  try {
    const auth = req.headers.authorization || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const user = await getSessionUser(token);
    if (!user) return res.status(401).json({ ok: false, error: "unauthorized" });

    try { await db.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS study_rewarded BOOLEAN DEFAULT FALSE"); } catch {}

    const fresh = await db.query("SELECT premium_expiry, study_rewarded FROM users WHERE email=$1", [user.email]);
    const row = fresh.rows[0] || {};
    if (row.study_rewarded) {
      return res.status(409).json({ ok: false, error: "already_rewarded" });
    }

    const months3 = 3 * 30 * 24 * 60 * 60 * 1000;
    const base = Math.max(Date.now(), Number(row.premium_expiry) || 0);
    const newExpiry = base + months3;

    await db.query(
      "UPDATE users SET premium_expiry=$1, study_rewarded=TRUE WHERE email=$2",
      [newExpiry, user.email]
    );
    invalidateSessionCache(user.email);
    broadcastEvent({ type: "subscription_updated", email: user.email, premiumExpiry: newExpiry });
    broadcastEvent({ type: "users_updated" });
    res.json({ ok: true, premiumExpiry: newExpiry, daysLeft: 90 });
  } catch (e) {
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

// 🎮 Game reward endpoint — تفعيل الاشتراك فوري عند الفوز باللعبة (بدون تدخل المدير)
// Secured: requires valid session token + one-time per user (game_rewarded flag)
app.post("/api/users/game-reward", async (req, res) => {
  try {
    const auth = req.headers.authorization || "";
    const token = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const user = await getSessionUser(token);
    if (!user) return res.status(401).json({ ok: false, error: "unauthorized" });

    // Ensure column exists for tracking one-time game reward
    try { await db.query("ALTER TABLE users ADD COLUMN IF NOT EXISTS game_rewarded BOOLEAN DEFAULT FALSE"); } catch {}

    const fresh = await db.query("SELECT premium_expiry, game_rewarded FROM users WHERE email=$1", [user.email]);
    const row = fresh.rows[0] || {};
    if (row.game_rewarded) {
      return res.status(409).json({ ok: false, error: "already_rewarded" });
    }

    const month1 = 30 * 24 * 60 * 60 * 1000;
    const base = Math.max(Date.now(), Number(row.premium_expiry) || 0);
    const newExpiry = base + month1;

    await db.query(
      "UPDATE users SET premium_expiry=$1, game_rewarded=TRUE WHERE email=$2",
      [newExpiry, user.email]
    );
    invalidateSessionCache(user.email);
    broadcastEvent({ type: "subscription_updated", email: user.email, premiumExpiry: newExpiry });
    broadcastEvent({ type: "users_updated" });
    res.json({ ok: true, premiumExpiry: newExpiry, daysLeft: 30 });
  } catch (e) {
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.delete("/api/users/:email", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const email = decodeURIComponent(req.params.email);
    if (req.adminActorIsModerator) {
      const target = await db.query("SELECT is_admin,is_super_admin,is_moderator FROM users WHERE email=$1 AND deleted_at IS NULL", [email]);
      if (!target.rows.length) return res.status(404).json({ error: "user_not_found" });
      if (target.rows[0].is_admin || target.rows[0].is_super_admin || target.rows[0].is_moderator) {
        return res.status(403).json({ ok: false, error: "forbidden", msg: "لا يمكن حذف حساب مدير أو مشرف" });
      }
    }
    await db.query("UPDATE users SET deleted_at=$1 WHERE email=$2", [Date.now(), email]);
    await db.query("DELETE FROM sessions WHERE user_id=$1", [email]);
    invalidateSessionCache(email);
    broadcastEvent({ type: "users_updated" });
    res.json({ ok: true });
  } catch { res.status(500).json({ error: "server error" }); }
});

// ══════════════════════════════════════════════
// 15. Subscriptions List
// ══════════════════════════════════════════════
app.get("/api/subscriptions/list", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const now = Date.now();
    const all = await db.query(
      "SELECT * FROM users WHERE premium_expiry > 0 AND deleted_at IS NULL ORDER BY premium_expiry DESC"
    );
    res.json(all.rows.map((u) => ({
      email: u.email,
      fullName: u.full_name,
      premiumExpiry: Number(u.premium_expiry),
      activationCode: u.activation_code,
      isActive: Number(u.premium_expiry) > now,
      daysLeft: Math.max(0, Math.ceil((Number(u.premium_expiry) - now) / 86_400_000)),
    })));
  } catch { res.json([]); }
});

app.get("/api/print-center/data", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });

    const type = String(req.query?.type || "").trim().toLowerCase();
    const limit = Math.min(1000, Math.max(1, Number.parseInt(req.query?.limit, 10) || 500));
    const now = Date.now();

    if (type === "invoices") {
      const parseInvoiceBound = (value) => {
        if (value === undefined || value === null || value === "") return null;
        const parsed = Number(value);
        return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : NaN;
      };
      const from = parseInvoiceBound(req.query?.from);
      const to = parseInvoiceBound(req.query?.to);
      const invoice = String(req.query?.invoice || "").trim().slice(0, 160);
      const paidOnly = String(req.query?.paidOnly || "").toLowerCase() === "true";
      const offsetValue = Number.parseInt(String(req.query?.offset || "0"), 10);
      const offset = Number.isSafeInteger(offsetValue) && offsetValue > 0
        ? Math.min(offsetValue, 1_000_000)
        : 0;
      if (Number.isNaN(from) || Number.isNaN(to) || (from !== null && to !== null && from >= to)) {
        return res.status(400).json({ ok: false, error: "invalid_invoice_period", msg: "حدد فترة فواتير صحيحة" });
      }
      const result = await db.query(
        `WITH all_invoices AS (
           SELECT 'fatora'::text AS provider, p.order_id::text AS order_id,
                  p.user_email::text AS user_email, u.full_name::text AS full_name,
                  p.amount::numeric AS amount, p.currency::text AS currency,
                  p.status::text AS status, p.provider_transaction_id::text AS transaction_id,
                  p.created_at::bigint AS created_at, COALESCE(p.paid_at,0)::bigint AS paid_at,
                  COALESCE(u.premium_expiry,0)::bigint AS premium_expiry,
                  COALESCE(NULLIF(p.paid_at,0),p.created_at)::bigint AS occurred_at
           FROM fatora_subscription_payments p
           LEFT JOIN users u ON LOWER(u.email)=LOWER(p.user_email)
           UNION ALL
           SELECT 'tap'::text, p.order_id::text, p.user_email::text, u.full_name::text,
                  p.amount::numeric, p.currency::text, p.status::text,
                  p.tap_charge_id::text, p.created_at::bigint, COALESCE(p.paid_at,0)::bigint,
                  COALESCE(u.premium_expiry,0)::bigint,
                  COALESCE(NULLIF(p.paid_at,0),p.created_at)::bigint
           FROM tap_subscription_payments p
           LEFT JOIN users u ON LOWER(u.email)=LOWER(p.user_email)
         )
         SELECT *, COUNT(*) OVER()::bigint AS total_count
         FROM all_invoices
         WHERE ($1::bigint IS NULL OR occurred_at >= $1)
           AND ($2::bigint IS NULL OR occurred_at < $2)
           AND ($3::text = '' OR POSITION(LOWER($3) IN LOWER(COALESCE(order_id,''))) > 0)
           AND ($4::boolean = false OR LOWER(COALESCE(status,'')) = 'paid')
         ORDER BY occurred_at DESC, order_id DESC
         LIMIT $5 OFFSET $6`,
        [from, to, invoice, paidOnly, limit, offset]
      );
      const records = result.rows.map((row) => ({
          id: String(row.order_id || ""),
          orderId: String(row.order_id || ""),
          provider: String(row.provider || ""),
          email: String(row.user_email || ""),
          fullName: String(row.full_name || ""),
          amount: Number(row.amount) || 0,
          currency: String(row.currency || ""),
          status: String(row.status || "pending"),
          transactionId: String(row.transaction_id || ""),
          createdAt: Number(row.created_at) || 0,
          paidAt: Number(row.paid_at) || 0,
          occurredAt: Number(row.occurred_at) || 0,
          premiumExpiry: Number(row.premium_expiry) || 0,
          isActive: Number(row.premium_expiry) > now,
        }));
      const totalCount = result.rows.length ? Number(result.rows[0].total_count) || 0 : 0;
      res.set("Cache-Control", "no-store");
      return res.json({
        ok: true, type, generatedAt: now, records, totalCount, offset,
        limit, hasMore: offset + records.length < totalCount,
      });
    }

    if (type === "subscriptions") {
      const result = await db.query(
        `SELECT email, full_name, premium_expiry, activation_code, created_at, banned
         FROM users
         WHERE premium_expiry > 0 AND deleted_at IS NULL
         ORDER BY premium_expiry DESC
         LIMIT $1`,
        [limit]
      );
      const records = result.rows.map((row) => {
        const expiry = Number(row.premium_expiry) || 0;
        return {
          id: String(row.email || ""),
          email: String(row.email || ""),
          fullName: String(row.full_name || ""),
          premiumExpiry: expiry,
          activationCode: String(row.activation_code || ""),
          createdAt: Number(row.created_at) || 0,
          status: expiry > now ? "active" : "expired",
          isActive: expiry > now,
          banned: !!row.banned,
        };
      });
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, type, generatedAt: now, records });
    }

    if (type === "users") {
      const result = await db.query(
        `SELECT email, full_name, created_at, premium_expiry, points, rank, banned
         FROM users
         WHERE deleted_at IS NULL
         ORDER BY created_at DESC
         LIMIT $1`,
        [limit]
      );
      const records = result.rows.map((row) => ({
        id: String(row.email || ""),
        email: String(row.email || ""),
        fullName: String(row.full_name || ""),
        createdAt: Number(row.created_at) || 0,
        premiumExpiry: Number(row.premium_expiry) || 0,
        points: Number(row.points) || 0,
        rank: String(row.rank || ""),
        banned: !!row.banned,
      }));
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, type, generatedAt: now, records });
    }

    if (type === "services") {
      const result = await db.query("SELECT value FROM settings WHERE key=$1 LIMIT 1", ["servicesOrder"]);
      let serviceOrder = result.rows[0]?.value;
      if (typeof serviceOrder === "string") {
        try { serviceOrder = JSON.parse(serviceOrder); } catch { serviceOrder = []; }
      }
      const records = (Array.isArray(serviceOrder) ? serviceOrder : [])
        .slice(0, 250)
        .map((item, index) => ({
          id: String(item?.id || item?.key || `service-${index + 1}`).slice(0, 120),
          name: String(item?.name || item?.title || item?.label || item?.id || `خدمة ${index + 1}`).slice(0, 160),
          visible: item?.visible !== false,
        }));
      res.set("Cache-Control", "no-store");
      return res.json({ ok: true, type, generatedAt: now, records });
    }

    return res.status(400).json({ ok: false, error: "invalid_print_data_type" });
  } catch (error) {
    console.error("print center data fetch failed:", error?.message || error);
    return res.status(500).json({ ok: false, error: "print_center_data_failed" });
  }
});

// تتبع تشغيلي محدود: لا نحفظ عنوان IP أو الموقع الدقيق.
const VISITOR_ID_PATTERN = /^[a-f0-9-]{16,80}$/i;
let lastVisitorCleanupAt = 0;

function visitorPage(body = {}) {
  const pageId = String(body.pageId || body.page || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 80);
  const pageTitle = String(body.pageTitle || "").replace(/[\u0000-\u001f\u007f<>]/g, " ").trim().slice(0, 120);
  return { pageId, pageTitle: pageTitle || pageId || "الصفحة الرئيسية" };
}

const ANALYTICS_PAGE_SERVICES = Object.freeze({
  explainPage: "explain",
  summaryPage: "summary",
  quizPage: "quiz",
  termquizPage: "termquiz",
  assignmentPage: "assignment",
  presentationPage: "presentation",
  projectPage: "project",
  researchPage: "research",
  thesisPage: "thesis",
  dosagePage: "dosage",
  patientPage: "patient",
  oscePage: "osce",
  imagePage: "image",
  comparePage: "compare",
  translatePage: "translate",
  assistantPage: "assistant",
  tutorPage: "tutor",
  humanTutorPage: "tutor",
  studyPage: "study",
  communityPage: "community-room",
  notesPage: "notes",
  feedbackPage: "feedback",
  healthCommissionPage: "healthcomm",
  kablanPage: "kablan",
  dictPage: "dict",
  medicalAtlasPage: "medical-atlas",
  salaPage: "sala",
  myAccountPage: "myaccount",
  usagePage: "guide",
  flashcardsPage: "flashcards",
  quickrevPage: "quickrev",
});
const ANALYTICS_SERVICE_LABELS = Object.freeze({
  explain: "شرح تفصيلي",
  summary: "ملخص ذكي",
  quiz: "اختبار متعدد",
  termquiz: "اختبار المصطلحات",
  assignment: "واجب أكاديمي",
  project: "بروجيكت",
  research: "بحث جامعي",
  thesis: "مشروع تخرج",
  presentation: "برزنتيشن",
  dosage: "حاسبة الجرعات",
  patient: "تشخيص حالة",
  osce: "الاختبار العملي OSCE",
  image: "تحليل الصور",
  "medical-atlas": "المكتبة الطبية المصوّرة",
  compare: "مقارنة الأمراض",
  translate: "ترجمة طبية",
  assistant: "مساعد ذكي",
  tutor: "المعلم الخصوصي",
  "community-room": "مجتمع التعلّم الصحي",
  notes: "ملاحظاتي",
  study: "خطة وتقدّم",
  feedback: "الاقتراحات",
  flashcards: "بطاقات تعليمية",
  quickrev: "مراجعة 60 ثانية",
  healthcomm: "اختبار الهيئة",
  kablan: "خدمة كيربلان",
  dict: "القاموس الطبي",
  sala: "متجر صلة",
  myaccount: "حسابي الشخصي",
  guide: "دليل النظام",
});
const ANALYTICS_SERVICE_IDS = new Set(Object.keys(ANALYTICS_SERVICE_LABELS));

function visitorSourceHost(value) {
  try {
    const url = new URL(String(value || ""));
    if (!["http:", "https:"].includes(url.protocol)) return "";
    return url.hostname.toLowerCase().replace(/^www\./, "").slice(0, 120);
  } catch {
    return "";
  }
}

function visitorDevice(req) {
  const ua = String(req.headers["user-agent"] || "").slice(0, 700);
  const deviceType = /ipad|tablet|silk/i.test(ua) ? "لوحي" : /mobile|android|iphone|ipod/i.test(ua) ? "هاتف" : "حاسوب";
  const browser = /edg\//i.test(ua) ? "Edge" : /firefox\//i.test(ua) ? "Firefox" : /opr\/|opera/i.test(ua) ? "Opera" : /chrome\//i.test(ua) ? "Chrome" : /safari\//i.test(ua) ? "Safari" : "متصفح آخر";
  const countryCode = String(
    req.headers["cf-ipcountry"] || req.headers["x-vercel-ip-country"] || req.headers["cloudfront-viewer-country"] || ""
  ).trim().toUpperCase().slice(0, 2).replace(/[^A-Z]/g, "");
  return { deviceType, browser, countryCode };
}

async function expireLiveVisitors(now = Date.now()) {
  const expired = await db.query(
    `WITH stale AS (
       DELETE FROM live_visitors WHERE last_seen<$1
       RETURNING visitor_id,page_id,page_title,source_host,device_type,browser,country_code
     )
     INSERT INTO visitor_activity
       (visitor_id,event_type,page_id,page_title,source_host,device_type,browser,country_code,happened_at)
     SELECT visitor_id,'exit',page_id,page_title,source_host,device_type,browser,country_code,$2 FROM stale`,
    [now - 90_000, now]
  );
  if (expired.rowCount) {
    broadcastAdminEvent({ type: "service_analytics_update", eventType: "exit", happenedAt: now });
  }
}

app.post("/api/track/visit", async (req, res) => {
  try {
    const visitorId = String(req.body?.visitorId || "").trim();
    if (!VISITOR_ID_PATTERN.test(visitorId)) return res.status(400).json({ ok: false, error: "invalid_visitor_id" });
    const day = new Date().toISOString().slice(0, 10);
    const unique = await db.query(
      "INSERT INTO visitor_daily_sessions(day,visitor_id) VALUES($1,$2) ON CONFLICT DO NOTHING RETURNING visitor_id",
      [day, visitorId]
    );
    if (unique.rowCount) {
      await db.query(
        `INSERT INTO visitor_daily_stats(day,visits,unique_sessions) VALUES($1,1,1)
         ON CONFLICT(day) DO UPDATE SET visits=visitor_daily_stats.visits+1,
           unique_sessions=visitor_daily_stats.unique_sessions+1`,
        [day]
      );
    }
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, recorded: !!unique.rowCount });
  } catch (error) {
    console.error("visitor daily count failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "visitor_count_failed" });
  }
});

app.get("/api/track/stats", async (_req, res) => {
  try {
    if (!(await isManagerRequest(_req))) return res.status(403).json({ ok: false, error: "manager_required" });
    const result = await db.query(
      `SELECT COALESCE(SUM(visits),0) AS total,
              COALESCE(SUM(unique_sessions),0) AS unique_all_time,
              COALESCE(SUM(visits) FILTER (WHERE day=CURRENT_DATE),0) AS today,
              COALESCE(SUM(unique_sessions) FILTER (WHERE day=CURRENT_DATE),0) AS today_unique,
              COALESCE(SUM(visits) FILTER (WHERE day>=CURRENT_DATE-6),0) AS last7,
              COALESCE(SUM(visits) FILTER (WHERE day>=CURRENT_DATE-29),0) AS last30
       FROM visitor_daily_stats`
    );
    const row = result.rows[0] || {};
    res.set("Cache-Control", "no-store");
    res.json({
      total: Number(row.total) || 0,
      uniqueAllTime: Number(row.unique_all_time) || 0,
      today: Number(row.today) || 0,
      todayUnique: Number(row.today_unique) || 0,
      last7: Number(row.last7) || 0,
      last30: Number(row.last30) || 0,
    });
  } catch (error) {
    console.error("visitor statistics failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "visitor_stats_failed" });
  }
});

app.post("/api/visitors/ping", async (req, res) => {
  try {
    const visitorId = String(req.body?.visitorId || "").trim();
    if (!VISITOR_ID_PATTERN.test(visitorId)) return res.status(400).json({ ok: false, error: "invalid_visitor_id" });
    const now = Date.now();
    const { pageId, pageTitle } = visitorPage(req.body || {});
    const sourceHost = visitorSourceHost(req.body?.referrer || "");
    const { deviceType, browser, countryCode } = visitorDevice(req);
    const prior = await db.query("SELECT page_id,last_seen FROM live_visitors WHERE visitor_id=$1", [visitorId]);
    const wasStale = prior.rowCount && Number(prior.rows[0].last_seen) < now - 90_000;
    const eventType = !prior.rowCount || wasStale ? "entry" : prior.rows[0].page_id !== pageId ? "page" : "";
    await db.query(
      `INSERT INTO live_visitors
         (visitor_id,page_id,page_title,source_host,device_type,browser,country_code,started_at,last_seen)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8)
       ON CONFLICT(visitor_id) DO UPDATE SET
         page_id=EXCLUDED.page_id,page_title=EXCLUDED.page_title,
         source_host=CASE WHEN live_visitors.source_host='' THEN EXCLUDED.source_host ELSE live_visitors.source_host END,
         device_type=EXCLUDED.device_type,browser=EXCLUDED.browser,
         country_code=CASE WHEN EXCLUDED.country_code='' THEN live_visitors.country_code ELSE EXCLUDED.country_code END,
         started_at=CASE WHEN live_visitors.last_seen<$9 THEN EXCLUDED.started_at ELSE live_visitors.started_at END,
         last_seen=EXCLUDED.last_seen`,
      [visitorId, pageId, pageTitle, sourceHost, deviceType, browser, countryCode, now, now - 90_000]
    );
    if (eventType) {
      await db.query(
        `INSERT INTO visitor_activity(visitor_id,event_type,page_id,page_title,source_host,device_type,browser,country_code,happened_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [visitorId, eventType, pageId, pageTitle, sourceHost, deviceType, browser, countryCode, now]
      );
      const serviceId = ANALYTICS_PAGE_SERVICES[pageId];
      if (serviceId) {
        await db.query(
          `INSERT INTO service_usage_events
             (visitor_id,service_id,event_type,happened_at,page_id,page_title,source_host,device_type,browser,country_code)
           VALUES($1,$2,'open',$3,$4,$5,$6,$7,$8,$9)`,
          [visitorId, serviceId, now, pageId, pageTitle, sourceHost, deviceType, browser, countryCode]
        );
      }
      broadcastAdminEvent({ type: "service_analytics_update", serviceId: serviceId || "", eventType, pageId, happenedAt: now });
      broadcastAdminEvent({ type: "live_visitor_update", action: eventType, pageTitle, happenedAt: now });
    }
    if (now - lastVisitorCleanupAt > 300_000) {
      lastVisitorCleanupAt = now;
      void db.query("DELETE FROM visitor_activity WHERE happened_at<$1", [now - 90 * 86_400_000]).catch(() => {});
      void db.query("DELETE FROM service_usage_events WHERE happened_at<$1", [now - 90 * 86_400_000]).catch(() => {});
      void expireLiveVisitors(now).catch(() => {});
      void db.query("DELETE FROM visitor_daily_sessions WHERE day<CURRENT_DATE-90").catch(() => {});
    }
    res.set("Cache-Control", "no-store");
    res.json({ ok: true });
  } catch (error) {
    console.error("live visitor update failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "visitor_ping_failed" });
  }
});

app.post("/api/visitors/leave", express.text({ type: "text/plain", limit: "2kb" }), async (req, res) => {
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body) : (req.body || {});
    const visitorId = String(body?.visitorId || "").trim();
    if (!VISITOR_ID_PATTERN.test(visitorId)) return res.status(400).json({ ok: false, error: "invalid_visitor_id" });
    const removed = await db.query("DELETE FROM live_visitors WHERE visitor_id=$1 RETURNING *", [visitorId]);
    if (removed.rowCount) {
      const row = removed.rows[0];
      const now = Date.now();
      await db.query(
        `INSERT INTO visitor_activity(visitor_id,event_type,page_id,page_title,source_host,device_type,browser,country_code,happened_at)
         VALUES($1,'exit',$2,$3,$4,$5,$6,$7,$8)`,
        [visitorId, row.page_id, row.page_title, row.source_host, row.device_type, row.browser, row.country_code, now]
      );
      broadcastAdminEvent({ type: "service_analytics_update", eventType: "exit", pageId: row.page_id, happenedAt: now });
      broadcastAdminEvent({ type: "live_visitor_update", action: "exit", happenedAt: now });
    }
    res.json({ ok: true });
  } catch (error) {
    console.error("live visitor exit failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "visitor_leave_failed" });
  }
});

const serviceAnalyticsTrackLimiter = rateLimit({
  windowMs: 60_000,
  max: 120,
  standardHeaders: true,
  legacyHeaders: false,
});

app.post("/api/analytics/service-event", serviceAnalyticsTrackLimiter, async (req, res) => {
  try {
    const visitorId = String(req.body?.visitorId || "").trim();
    const serviceId = String(req.body?.serviceId || "").trim().toLowerCase();
    if (!VISITOR_ID_PATTERN.test(visitorId) || !ANALYTICS_SERVICE_IDS.has(serviceId)) {
      return res.status(400).json({ ok: false, error: "invalid_service_event" });
    }
    const happenedAt = Date.now();
    const { pageId, pageTitle } = visitorPage(req.body || {});
    const { deviceType, browser, countryCode } = visitorDevice(req);
    const sourceHost = visitorSourceHost(req.body?.referrer || req.headers.referer || "");
    const requestedOutcome = String(req.body?.outcome || "").trim().toLowerCase();
    const outcome = ["success", "failure"].includes(requestedOutcome) ? requestedOutcome : "";
    const requestedEventType = String(req.body?.eventType || "").trim().toLowerCase();
    const eventType = requestedEventType === "interaction" ? "interaction" : "request";
    const durationMs = Math.max(0, Math.min(600_000, Math.trunc(Number(req.body?.durationMs) || 0)));
    await db.query(
      `INSERT INTO service_usage_events
         (visitor_id,service_id,event_type,happened_at,page_id,page_title,source_host,device_type,browser,country_code,outcome,duration_ms)
       VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
      [visitorId, serviceId, eventType, happenedAt, pageId, pageTitle, sourceHost, deviceType, browser, countryCode, outcome, durationMs]
    );
    broadcastAdminEvent({ type: "service_analytics_update", serviceId, eventType, outcome, happenedAt });
    res.set("Cache-Control", "no-store");
    res.status(202).json({ ok: true });
  } catch (error) {
    console.error("service analytics event failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "service_event_failed" });
  }
});

app.get("/api/admin/service-analytics", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    const requestedDays = Number.parseInt(String(req.query.days || "7"), 10);
    const days = [7, 30, 90].includes(requestedDays) ? requestedDays : 7;
    const now = Date.now();
    const currentFrom = now - days * 86_400_000;
    const previousFrom = now - days * 2 * 86_400_000;
    const [aggregate, settingsResult] = await Promise.all([
      db.query(
        `SELECT service_id,
                COUNT(*) FILTER (WHERE event_type='open' AND happened_at >= $1)::int AS opens,
                COUNT(*) FILTER (WHERE event_type='request' AND happened_at >= $1)::int AS requests,
                COUNT(*) FILTER (WHERE event_type='interaction' AND happened_at >= $1)::int AS interactions,
                COUNT(*) FILTER (WHERE event_type='request' AND outcome='success' AND happened_at >= $1)::int AS successful_requests,
                COUNT(*) FILTER (WHERE event_type='request' AND outcome='failure' AND happened_at >= $1)::int AS failed_requests,
                COALESCE(AVG(duration_ms) FILTER (WHERE event_type='request' AND outcome IN ('success','failure') AND happened_at >= $1),0)::int AS average_response_ms,
                COUNT(DISTINCT visitor_id) FILTER (WHERE happened_at >= $1)::int AS visitors,
                COUNT(*) FILTER (WHERE event_type='open' AND happened_at >= $2 AND happened_at < $1)::int AS previous_opens,
                COUNT(*) FILTER (WHERE event_type='request' AND happened_at >= $2 AND happened_at < $1)::int AS previous_requests
         FROM service_usage_events
         WHERE happened_at >= $2
         GROUP BY service_id`,
        [currentFrom, previousFrom]
      ),
      db.query("SELECT key,value FROM settings WHERE key IN ($1,$2)", ["servicesOrder", "svcSettings"]),
    ]);
    const settings = Object.fromEntries(settingsResult.rows.map((row) => [row.key, row.value]));
    const configuredServices = Array.isArray(settings.servicesOrder) ? settings.servicesOrder : [];
    const customSettings = settings.svcSettings && typeof settings.svcSettings === "object"
      ? settings.svcSettings : {};
    const configuredById = new Map(configuredServices
      .filter((item) => item && typeof item.id === "string")
      .map((item) => [item.id, item]));
    const metricsById = new Map(aggregate.rows.map((row) => [row.service_id, row]));
    const ids = new Set([...ANALYTICS_SERVICE_IDS, ...configuredById.keys()]);
    const number = (row, key) => Math.max(0, Number(row?.[key]) || 0);
    const services = [...ids].map((serviceId) => {
      const configured = configuredById.get(serviceId) || {};
      const custom = customSettings[serviceId] && typeof customSettings[serviceId] === "object"
        ? customSettings[serviceId] : {};
      const row = metricsById.get(serviceId);
      return {
        id: serviceId,
        name: String(custom.name || configured.name || ANALYTICS_SERVICE_LABELS[serviceId] || serviceId).slice(0, 160),
        visible: configured.visible !== false,
        opens: number(row, "opens"),
        requests: number(row, "requests"),
        interactions: number(row, "interactions"),
        successfulRequests: number(row, "successful_requests"),
        failedRequests: number(row, "failed_requests"),
        averageResponseMs: number(row, "average_response_ms"),
        visitors: number(row, "visitors"),
        previousOpens: number(row, "previous_opens"),
        previousRequests: number(row, "previous_requests"),
      };
    }).sort((a, b) => b.requests - a.requests || b.opens - a.opens || a.name.localeCompare(b.name, "ar"));
    const totalOpens = services.reduce((sum, item) => sum + item.opens, 0);
    const totalRequests = services.reduce((sum, item) => sum + item.requests, 0);
    const totalInteractions = services.reduce((sum, item) => sum + item.interactions, 0);
    const totalVisitors = aggregate.rows.reduce((sum, row) => sum + number(row, "visitors"), 0);
    const totalSuccessfulRequests = services.reduce((sum, item) => sum + item.successfulRequests, 0);
    const totalFailedRequests = services.reduce((sum, item) => sum + item.failedRequests, 0);
    const measuredRequests = totalSuccessfulRequests + totalFailedRequests;
    const averageResponseMs = measuredRequests
      ? Math.round(services.reduce((sum, item) => sum + item.averageResponseMs * (item.successfulRequests + item.failedRequests), 0) / measuredRequests)
      : 0;
    res.set("Cache-Control", "no-store");
    return res.json({
      ok: true,
      generatedAt: now,
      days,
      retentionDays: 90,
      totals: {
        opens: totalOpens,
        requests: totalRequests,
        interactions: totalInteractions,
        successfulRequests: totalSuccessfulRequests,
        failedRequests: totalFailedRequests,
        averageResponseMs,
        serviceVisitors: totalVisitors,
      },
      services,
    });
  } catch (error) {
    console.error("service analytics fetch failed:", error?.message || error);
    return res.status(500).json({ ok: false, error: "service_analytics_failed" });
  }
});

app.get("/api/admin/service-analytics/events", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    const requestedDays = Number.parseInt(String(req.query.days || "7"), 10);
    const days = [1, 7, 30, 90].includes(requestedDays) ? requestedDays : 7;
    const requestedType = String(req.query.type || "").trim().toLowerCase();
    const allowedTypes = new Set(["entry", "page", "exit", "open", "interaction", "request"]);
    if (requestedType && !allowedTypes.has(requestedType)) {
      return res.status(400).json({ ok: false, error: "invalid_event_type" });
    }
    const serviceId = String(req.query.serviceId || "").trim().toLowerCase();
    if (serviceId && !ANALYTICS_SERVICE_IDS.has(serviceId)) {
      return res.status(400).json({ ok: false, error: "invalid_service_id" });
    }
    const query = String(req.query.q || "").trim().slice(0, 100);
    const requestedLimit = Number.parseInt(String(req.query.limit || "50"), 10);
    const limit = Number.isFinite(requestedLimit) ? Math.min(200, Math.max(1, requestedLimit)) : 50;
    const requestedOffset = Number.parseInt(String(req.query.offset || "0"), 10);
    const offset = Number.isFinite(requestedOffset) ? Math.min(200_000, Math.max(0, requestedOffset)) : 0;
    const since = Date.now() - days * 86_400_000;
    const pageServiceCase = `CASE page_id ${
      Object.entries(ANALYTICS_PAGE_SERVICES)
        .map(([pageId, mappedService]) => `WHEN '${pageId}' THEN '${mappedService}'`)
        .join(" ")
    } ELSE '' END`;
    const eventCte = `
      WITH events AS (
        SELECT ('visit-' || id::TEXT) AS id, visitor_id, event_type, page_id, page_title,
               source_host, device_type, browser, country_code, happened_at,
               ${pageServiceCase} AS service_id, ''::TEXT AS outcome, 0::INTEGER AS duration_ms
        FROM visitor_activity WHERE happened_at >= $1
        UNION ALL
        SELECT ('service-' || id::TEXT) AS id, visitor_id, event_type, page_id, page_title,
               source_host, device_type, browser, country_code, happened_at,
               service_id, outcome, duration_ms
        FROM service_usage_events WHERE happened_at >= $1
      )
    `;
    const where = `($2::TEXT = '' OR event_type = $2)
      AND ($3::TEXT = '' OR service_id = $3)
      AND ($4::TEXT = '' OR CONCAT_WS(' ', visitor_id, RIGHT(visitor_id,6), page_id, page_title,
            source_host, device_type, browser, country_code, service_id, outcome) ILIKE $4)`;
    const values = [since, requestedType, serviceId, query ? `%${query}%` : ""];
    const [eventsResult, countResult] = await Promise.all([
      db.query(
        `${eventCte}
         SELECT id,visitor_id,event_type,page_id,page_title,source_host,device_type,browser,country_code,
                happened_at,service_id,outcome,duration_ms
         FROM events WHERE ${where}
         ORDER BY happened_at DESC,id DESC
         LIMIT $5 OFFSET $6`,
        [...values, limit, offset]
      ),
      db.query(`${eventCte} SELECT COUNT(*)::INTEGER AS total FROM events WHERE ${where}`, values),
    ]);
    const total = Math.max(0, Number(countResult.rows[0]?.total) || 0);
    const visitorKey = (value) => String(value || "").slice(-6);
    const events = eventsResult.rows.map((row) => {
      const mappedService = row.service_id || ANALYTICS_PAGE_SERVICES[row.page_id] || "";
      return {
        id: row.id,
        visitorKey: visitorKey(row.visitor_id),
        eventType: row.event_type,
        serviceId: mappedService,
        serviceName: ANALYTICS_SERVICE_LABELS[mappedService] || row.page_title || row.page_id || "—",
        pageId: row.page_id || "",
        pageTitle: row.page_title || row.page_id || "",
        sourceHost: row.source_host || "",
        device: row.device_type || "",
        browser: row.browser || "",
        countryCode: row.country_code || "",
        outcome: row.outcome || "",
        durationMs: Math.max(0, Number(row.duration_ms) || 0),
        happenedAt: Number(row.happened_at) || 0,
      };
    });
    res.set("Cache-Control", "no-store");
    res.json({
      ok: true,
      generatedAt: Date.now(),
      days,
      retentionDays: 90,
      total,
      offset,
      limit,
      hasMore: offset + events.length < total,
      events,
    });
  } catch (error) {
    console.error("service analytics events fetch failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "service_analytics_events_failed" });
  }
});

app.get("/api/admin/live-visitors", async (req, res) => {
  try {
    if (!(await isManagerRequest(req))) return res.status(403).json({ ok: false, error: "manager_required" });
    const now = Date.now();
    const activeSince = now - 90_000;
    await expireLiveVisitors(now);
    const [visitors, pages, activity] = await Promise.all([
      db.query(
        `SELECT visitor_id,page_id,page_title,source_host,device_type,browser,country_code,started_at,last_seen
         FROM live_visitors WHERE last_seen>=$1 ORDER BY last_seen DESC LIMIT 500`,
        [activeSince]
      ),
      db.query(
        `SELECT page_id,page_title,COUNT(*)::int AS visitors
         FROM live_visitors WHERE last_seen>=$1 GROUP BY page_id,page_title ORDER BY COUNT(*) DESC LIMIT 30`,
        [activeSince]
      ),
      db.query(
        `SELECT visitor_id,event_type,page_title,source_host,device_type,browser,country_code,happened_at
         FROM visitor_activity WHERE happened_at>=$1 ORDER BY happened_at DESC LIMIT 80`,
        [now - 86_400_000]
      ),
    ]);
    const visitorKey = (value) => String(value || "").slice(-6);
    res.set("Cache-Control", "no-store");
    res.json({
      ok: true,
      generatedAt: now,
      visitors: visitors.rows.map((row) => ({
        visitorKey: visitorKey(row.visitor_id),
        pageId: row.page_id,
        pageTitle: row.page_title,
        sourceHost: row.source_host,
        device: row.device_type,
        browser: row.browser,
        countryCode: row.country_code,
        startedAt: Number(row.started_at) || 0,
        lastSeen: Number(row.last_seen) || 0,
      })),
      pages: pages.rows.map((row) => ({ pageId: row.page_id, pageTitle: row.page_title, visitors: Number(row.visitors) || 0 })),
      activity: activity.rows.map((row) => ({
        visitorKey: visitorKey(row.visitor_id),
        eventType: row.event_type,
        pageTitle: row.page_title,
        sourceHost: row.source_host,
        device: row.device_type,
        browser: row.browser,
        countryCode: row.country_code,
        happenedAt: Number(row.happened_at) || 0,
      })),
    });
  } catch (error) {
    console.error("live visitor list failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "live_visitors_failed" });
  }
});

// ══════════════════════════════════════════════
// 16. Broadcast — إذاعة للجميع
// ══════════════════════════════════════════════
app.post("/api/broadcast", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const body = req.body || {};
    const message = String(body.message || "").replace(/\u0000/g, "").trim().slice(0, 1000);
    const notifType = ["info","success","warning","error"].includes(String(body.notifType || body.type || "info"))
      ? String(body.notifType || body.type || "info") : "info";
    const targetEmail = String(body.targetEmail || "").trim().toLowerCase().slice(0, 254);
    if (!message) return res.status(400).json({ ok: false, error: "message_required" });
    const idPrefix = randomBytes(16).toString("hex");
    const createdAt = Date.now();
    const recipients = await db.query(
      `INSERT INTO notifications (id,user_email,message,type,read,created_at)
       SELECT $1 || ':' || lower(email), lower(email), $2, $3, FALSE, $4
       FROM users
       WHERE deleted_at IS NULL AND banned=FALSE
         AND ($5::text = '' OR lower(email)=$5)
       RETURNING user_email`,
      [idPrefix, message, notifType, createdAt, targetEmail]
    );
    if (targetEmail && !recipients.rowCount) {
      return res.status(404).json({ ok: false, error: "target_user_not_found" });
    }
    broadcastEvent({ type: "broadcast", message, notifType }, targetEmail || null);
    res.json({ ok: true, reached: recipients.rowCount });
  } catch (error) {
    console.error("broadcast error:", error?.message || error);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

// ══════════════════════════════════════════════
// 17. Stats — إحصائيات لوحة التحكم
// ══════════════════════════════════════════════
app.get("/api/admin/reports", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    const requestedDays = Number.parseInt(String(req.query.days || "30"), 10);
    const days = new Set([7, 30, 90]).has(requestedDays) ? requestedDays : 30;
    const now = Date.now();
    const since = now - days * 24 * 60 * 60 * 1000;
    const sinceDate = new Date(since).toISOString().slice(0, 10);
    const [health, userSummary, codeSummary, feedbackSummary, userTrend, visitorTrend] = await Promise.all([
      db.query("SELECT 1 AS ok"),
      db.query(
        `SELECT COUNT(*) FILTER (WHERE deleted_at IS NULL) AS total_users,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND created_at >= $1) AS new_users,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND last_seen >= $2) AS active_30d,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND premium_expiry > $3) AS active_subscriptions,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND premium_expiry > $3 AND premium_expiry <= $4) AS expiring_7d,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND banned=TRUE) AS banned_users,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND is_moderator=TRUE) AS moderators
         FROM users`,
        [since, now - 30 * 24 * 60 * 60 * 1000, now, now + 7 * 24 * 60 * 60 * 1000]
      ),
      db.query(
        `SELECT COUNT(*) AS total_codes,
                COUNT(*) FILTER (WHERE active=TRUE) AS active_codes,
                COUNT(*) FILTER (WHERE used_count > 0) AS used_codes,
                COUNT(*) FILTER (WHERE active=TRUE AND used_count < max_uses) AS available_codes
         FROM codes`
      ),
      db.query(
        `SELECT COUNT(*) FILTER (WHERE read=FALSE) AS unread_feedback,
                COUNT(*) FILTER (WHERE created_at >= $1) AS period_feedback
         FROM feedback`,
        [since]
      ),
      db.query(
        `SELECT to_char(date_trunc('day',to_timestamp(created_at/1000.0))::date,'YYYY-MM-DD') AS day,
                COUNT(*) AS new_users
         FROM users
         WHERE deleted_at IS NULL AND created_at >= $1
         GROUP BY 1 ORDER BY 1`,
        [since]
      ),
      db.query(
        `SELECT to_char(day,'YYYY-MM-DD') AS day,
                COALESCE(SUM(visits),0) AS visits,
                COALESCE(SUM(unique_sessions),0) AS unique_sessions
         FROM visitor_daily_stats
         WHERE day >= $1::date
         GROUP BY day ORDER BY day`,
        [sinceDate]
      )
    ]);
    const byDay = new Map();
    for (const row of userTrend.rows) {
      byDay.set(row.day, { day: row.day, newUsers: Number(row.new_users) || 0, visits: 0, uniqueSessions: 0 });
    }
    for (const row of visitorTrend.rows) {
      const current = byDay.get(row.day) || { day: row.day, newUsers: 0, visits: 0, uniqueSessions: 0 };
      current.visits = Number(row.visits) || 0;
      current.uniqueSessions = Number(row.unique_sessions) || 0;
      byDay.set(row.day, current);
    }
    for (let offset = 0; offset < days; offset++) {
      const day = new Date(now - offset * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      if (!byDay.has(day)) byDay.set(day, { day, newUsers: 0, visits: 0, uniqueSessions: 0 });
    }
    const daily = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
    const usersRow = userSummary.rows[0] || {};
    const codesRow = codeSummary.rows[0] || {};
    const feedbackRow = feedbackSummary.rows[0] || {};
    const numeric = (value) => Number(value) || 0;
    res.set("Cache-Control", "no-store");
    res.json({
      ok: true, days, generatedAt: now,
      health: { database: health.rowCount === 1 ? "connected" : "unknown" },
      summary: {
        totalUsers: numeric(usersRow.total_users),
        newUsers: numeric(usersRow.new_users),
        activeUsers30d: numeric(usersRow.active_30d),
        activeSubscriptions: numeric(usersRow.active_subscriptions),
        expiringSubscriptions7d: numeric(usersRow.expiring_7d),
        bannedUsers: numeric(usersRow.banned_users),
        moderators: numeric(usersRow.moderators),
        totalCodes: numeric(codesRow.total_codes),
        activeCodes: numeric(codesRow.active_codes),
        usedCodes: numeric(codesRow.used_codes),
        availableCodes: numeric(codesRow.available_codes),
        unreadFeedback: numeric(feedbackRow.unread_feedback),
        periodFeedback: numeric(feedbackRow.period_feedback),
        visits: daily.reduce((sum, row) => sum + row.visits, 0),
        uniqueSessions: daily.reduce((sum, row) => sum + row.uniqueSessions, 0)
      },
      daily
    });
  } catch (error) {
    console.error("admin report failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "report_failed", msg: "تعذر إنشاء التقرير" });
  }
});

const FINANCE_EXPENSE_CATEGORIES = new Set([
  "hosting", "marketing", "software", "payment_fees", "salaries", "operations", "refund", "other"
]);
function financeParseUtcDay(value) {
  const text = String(value || "").trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
  const [year, month, day] = text.split("-").map(Number);
  const time = Date.UTC(year, month - 1, day);
  return new Date(time).toISOString().slice(0, 10) === text ? time : null;
}

app.get("/api/admin/finance/summary", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const defaultFrom = new Date(now - 29 * 86_400_000).toISOString().slice(0, 10);
    const from = String(req.query.from || defaultFrom);
    const to = String(req.query.to || today);
    const start = financeParseUtcDay(from);
    const endStart = financeParseUtcDay(to);
    if (start === null || endStart === null || start > endStart) {
      return res.status(400).json({ ok: false, error: "invalid_finance_period", msg: "حدد فترة صحيحة للتقرير" });
    }
    const endExclusive = endStart + 86_400_000;
    const days = Math.ceil((endExclusive - start) / 86_400_000);
    if (days > 366) return res.status(400).json({ ok: false, error: "finance_period_too_large", msg: "أقصى فترة للتقرير سنة واحدة" });
    const limit = Math.max(1, Math.min(250, Number.parseInt(String(req.query.limit || "100"), 10) || 100));
    const tapCurrency = String(TAP_CURRENCY || "XXX").toUpperCase();
    const fatoraCurrency = String(FATORA_CURRENCY || "XXX").toUpperCase();
    const ledgerSql = `
      SELECT 'income'::text AS kind,'subscription'::text AS source,
             p.order_id::text AS id,p.order_id::text AS reference,p.user_email::text AS party,
             'اشتراك A+ الطبي'::text AS description,''::text AS category,
             p.amount::numeric AS amount,p.currency::text AS currency,p.status::text AS status,
             COALESCE(NULLIF(p.paid_at,0),p.created_at)::bigint AS occurred_at,
             ''::text AS created_by,0::bigint AS voided_at,''::text AS void_reason
      FROM fatora_subscription_payments p
      WHERE COALESCE(NULLIF(p.paid_at,0),p.created_at)>=$1 AND COALESCE(NULLIF(p.paid_at,0),p.created_at)<$2
      UNION ALL
      SELECT 'income','subscription',p.order_id::text,p.order_id::text,p.user_email::text,
             'اشتراك A+ الطبي','',p.amount::numeric,p.currency::text,p.status::text,
             COALESCE(NULLIF(p.paid_at,0),p.created_at)::bigint,'',0::bigint,''
      FROM tap_subscription_payments p
      WHERE COALESCE(NULLIF(p.paid_at,0),p.created_at)>=$1 AND COALESCE(NULLIF(p.paid_at,0),p.created_at)<$2
      UNION ALL
      SELECT 'income','private_tutor',p.id::text,p.transaction_no::text,p.student_email::text,
             'خدمة معلم خصوصي','',p.amount::numeric,
             CASE WHEN COALESCE(p.tap_charge_id,'')<>'' THEN $3::text ELSE $4::text END,p.status::text,
             COALESCE(NULLIF(p.paid_at,0),p.created_at)::bigint,'',0::bigint,''
      FROM private_tutor_payments p
      WHERE COALESCE(NULLIF(p.paid_at,0),p.created_at)>=$1 AND COALESCE(NULLIF(p.paid_at,0),p.created_at)<$2
      UNION ALL
      SELECT 'expense','expense',e.id::text,e.reference_no::text,e.created_by::text,
             e.description::text,e.category::text,e.amount::numeric,e.currency::text,
             CASE WHEN e.voided_at>0 THEN 'voided' ELSE 'recorded' END,
             e.expense_date::bigint,e.created_by::text,e.voided_at::bigint,e.void_reason::text
      FROM business_expenses e
      WHERE e.expense_date>=$1 AND e.expense_date<$2
    `;
    const [totalsResult, ledgerResult] = await Promise.all([
      db.query(
        `WITH ledger AS (${ledgerSql})
         SELECT UPPER(COALESCE(NULLIF(currency,''),'غير محدد')) AS currency,
                COALESCE(SUM(amount) FILTER (WHERE kind='income' AND status='paid'),0) AS income,
                COALESCE(SUM(amount) FILTER (WHERE kind='income' AND status='pending'),0) AS pending,
                COALESCE(SUM(amount) FILTER (WHERE kind='expense' AND voided_at=0),0) AS expenses,
                COUNT(*) FILTER (WHERE kind='income' AND status='paid') AS income_count,
                COUNT(*) FILTER (WHERE kind='income' AND status='pending') AS pending_count,
                COUNT(*) FILTER (WHERE kind='expense' AND voided_at=0) AS expense_count,
                COUNT(*) FILTER (WHERE kind='expense' AND voided_at>0) AS voided_expense_count
         FROM ledger
         GROUP BY UPPER(COALESCE(NULLIF(currency,''),'غير محدد'))
         ORDER BY currency`,
         [start, endExclusive, tapCurrency, fatoraCurrency]
      ),
      db.query(
        `WITH ledger AS (${ledgerSql})
         SELECT * FROM ledger
         ORDER BY occurred_at DESC,id DESC
         LIMIT $5`,
        [start, endExclusive, tapCurrency, fatoraCurrency, limit]
      )
    ]);
    const currencies = totalsResult.rows.map((row) => {
      const income = Number(row.income) || 0;
      const expenses = Number(row.expenses) || 0;
      return {
        currency: String(row.currency || "غير محدد"),
        income,
        expenses,
        net: income - expenses,
        pending: Number(row.pending) || 0,
        incomeCount: Number(row.income_count) || 0,
        pendingCount: Number(row.pending_count) || 0,
        expenseCount: Number(row.expense_count) || 0,
        voidedExpenseCount: Number(row.voided_expense_count) || 0,
      };
    });
    res.set("Cache-Control", "no-store");
    res.json({
      ok: true,
      period: { from, to, days },
      generatedAt: now,
      currencyPolicy: "Totals are grouped by currency; no currency conversion is applied.",
      summary: currencies,
      transactions: ledgerResult.rows.map((row) => ({
        id: String(row.id || ""),
        kind: String(row.kind || ""),
        source: String(row.source || ""),
        reference: String(row.reference || ""),
        party: String(row.party || ""),
        description: String(row.description || ""),
        category: String(row.category || ""),
        amount: Number(row.amount) || 0,
        currency: String(row.currency || ""),
        status: String(row.status || ""),
        occurredAt: Number(row.occurred_at) || 0,
        createdBy: String(row.created_by || ""),
        voidedAt: Number(row.voided_at) || 0,
        voidReason: String(row.void_reason || ""),
      })),
      recordLimit: limit,
    });
  } catch (error) {
    console.error("admin finance summary failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "finance_summary_failed", msg: "تعذر تحميل التقرير المالي" });
  }
});

app.post("/api/admin/finance/expenses", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const description = String(body.description || "").trim().slice(0, 160);
    const category = String(body.category || "").trim().toLowerCase();
    const currency = String(body.currency || "").trim().toUpperCase();
    const amountInput = Number(body.amount);
    const expenseDate = financeParseUtcDay(body.expenseDate);
    const referenceNo = String(body.referenceNo || "").trim().slice(0, 100);
    const notes = String(body.notes || "").trim().slice(0, 1000);
    if (description.length < 3 || !FINANCE_EXPENSE_CATEGORIES.has(category) ||
        !Number.isFinite(amountInput) || amountInput <= 0 || amountInput > 1_000_000_000 ||
        !/^[A-Z]{3}$/.test(currency) || expenseDate === null) {
      return res.status(400).json({ ok: false, error: "invalid_expense", msg: "تحقق من وصف المصروف والمبلغ والعملة والتاريخ" });
    }
    const amount = Number(amountInput.toFixed(2));
    if (amount <= 0) return res.status(400).json({ ok: false, error: "invalid_expense_amount", msg: "المبلغ غير صالح" });
    const actorEmail = String(req.adminActor?.email || "").trim().toLowerCase();
    if (!actorEmail) return res.status(403).json({ ok: false, error: "forbidden" });
    const id = `EXP-${Date.now()}-${randomBytes(8).toString("hex")}`;
    const createdAt = Date.now();
    const result = await db.query(
      `INSERT INTO business_expenses
       (id,description,category,amount,currency,expense_date,reference_no,notes,created_by,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING id,description,category,amount,currency,expense_date,reference_no,notes,created_by,created_at`,
      [id, description, category, amount, currency, expenseDate, referenceNo, notes, actorEmail, createdAt]
    );
    await auditLog("finance_expense_created", actorEmail, {
      expenseId: id, amount, currency, category, expenseDate, referenceNo
    });
    const row = result.rows[0];
    res.status(201).json({
      ok: true,
      expense: {
        id: row.id, description: row.description, category: row.category,
        amount: Number(row.amount) || 0, currency: row.currency,
        expenseDate: Number(row.expense_date) || 0, referenceNo: row.reference_no,
        notes: row.notes, createdBy: row.created_by, createdAt: Number(row.created_at) || 0
      }
    });
  } catch (error) {
    console.error("admin finance expense create failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "finance_expense_create_failed", msg: "تعذر تسجيل المصروف" });
  }
});

app.post("/api/admin/finance/expenses/:id/void", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    const actorEmail = String(req.adminActor?.email || "").trim().toLowerCase();
    const id = String(req.params.id || "").trim().slice(0, 100);
    const reason = String(req.body?.reason || "").trim().slice(0, 300);
    if (!actorEmail || !id || reason.length < 3) {
      return res.status(400).json({ ok: false, error: "void_reason_required", msg: "اكتب سببًا واضحًا لإلغاء القيد" });
    }
    const voidedAt = Date.now();
    const result = await db.query(
      `UPDATE business_expenses
       SET voided_at=$2,voided_by=$3,void_reason=$4
       WHERE id=$1 AND voided_at=0
       RETURNING id,amount,currency,category`,
      [id, voidedAt, actorEmail, reason]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "expense_not_found_or_voided", msg: "القيد غير موجود أو ملغى مسبقًا" });
    await auditLog("finance_expense_voided", actorEmail, {
      expenseId: id, amount: Number(result.rows[0].amount) || 0,
      currency: result.rows[0].currency, category: result.rows[0].category, reason
    });
    res.json({ ok: true, id, voidedAt });
  } catch (error) {
    console.error("admin finance expense void failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "finance_expense_void_failed", msg: "تعذر إلغاء القيد" });
  }
});

app.get("/api/admin/audit-log", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    await db.query(
      `CREATE TABLE IF NOT EXISTS audit_log (
        id SERIAL PRIMARY KEY, action TEXT NOT NULL, actor TEXT, details JSONB, ip TEXT, ts BIGINT NOT NULL
      )`
    );
    const limit = Math.max(1, Math.min(200, Number.parseInt(String(req.query.limit || "100"), 10) || 100));
    const result = await db.query(
      "SELECT id,action,actor,details,ip,ts FROM audit_log ORDER BY ts DESC,id DESC LIMIT $1",
      [limit]
    );
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, events: result.rows });
  } catch (error) {
    console.error("admin audit log failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "audit_log_failed", msg: "تعذر تحميل سجل النشاط" });
  }
});

app.get("/api/stats", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ error: "forbidden" });
    const now = Date.now();
    const today = new Date(now).toISOString().slice(0, 10);
    const [users, codes, ads, feedback, liveVisitors, openErrors, pendingTutorApplications, pendingTutorBookings, todayVisits] = await Promise.all([
      db.query(
        `SELECT COUNT(*) FILTER (WHERE deleted_at IS NULL) AS total_users,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND last_seen >= $1) AS active_users_30d,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND created_at >= $1) AS new_users_30d,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND premium_expiry > $2) AS active_subscriptions,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND premium_expiry > $2 AND premium_expiry <= $3) AS expiring_subscriptions_7d,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND banned=TRUE) AS banned_users,
                COUNT(*) FILTER (WHERE deleted_at IS NULL AND is_moderator=TRUE) AS moderators
         FROM users`,
        [now - 30 * 24 * 60 * 60 * 1000, now, now + 7 * 24 * 60 * 60 * 1000]
      ),
      db.query(
        `SELECT COUNT(*) AS total_codes,
                COUNT(*) FILTER (WHERE active=TRUE) AS active_codes,
                COUNT(*) FILTER (WHERE used_count > 0) AS used_codes,
                COUNT(*) FILTER (WHERE active=TRUE AND used_count < max_uses) AS available_codes
         FROM codes`
      ),
      db.query(
        "SELECT COUNT(*) AS total_ads, COUNT(*) FILTER (WHERE active=TRUE) AS active_ads FROM ads"
      ),
      db.query("SELECT COUNT(*) AS unread_feedback FROM feedback WHERE read=FALSE"),
      db.query("SELECT COUNT(*) AS live_visitors FROM live_visitors WHERE last_seen >= $1", [now - 90_000]),
      db.query("SELECT COUNT(*) AS open_errors FROM app_errors WHERE status='open'"),
      db.query("SELECT COUNT(*) AS pending_applications FROM private_tutor_applications WHERE status='pending'"),
      db.query("SELECT COUNT(*) AS pending_bookings FROM private_tutor_bookings WHERE status='pending'"),
      db.query("SELECT visits,unique_sessions FROM visitor_daily_stats WHERE day=$1::date", [today]),
    ]);
    const numeric = (row, key) => Number.parseInt(row?.[key] || "0", 10) || 0;
    const userStats = users.rows[0] || {};
    const codeStats = codes.rows[0] || {};
    const adStats = ads.rows[0] || {};
    const todayStats = todayVisits.rows[0] || {};
    const permissions = sanitizePermissions(req.adminActor?.permissions);
    const isScopedModerator = req.adminActorIsModerator === true;
    res.set("Cache-Control", "no-store");
    res.json({
      ok: true,
      generatedAt: now,
      totalUsers: numeric(userStats, "total_users"),
      activeCodes: numeric(codeStats, "active_codes"),
      totalCodes: numeric(codeStats, "total_codes"),
      usedCodes: numeric(codeStats, "used_codes"),
      availableCodes: numeric(codeStats, "available_codes"),
      activeSubcriptions: numeric(userStats, "active_subscriptions"),
      activeSubscriptions: numeric(userStats, "active_subscriptions"),
      unreadFeedback: !isScopedModerator || permissions.canViewFeedback === true ? numeric(feedback.rows[0], "unread_feedback") : null,
      activeUsers30d: numeric(userStats, "active_users_30d"),
      newUsers30d: numeric(userStats, "new_users_30d"),
      expiringSubscriptions7d: numeric(userStats, "expiring_subscriptions_7d"),
      bannedUsers: numeric(userStats, "banned_users"),
      moderators: numeric(userStats, "moderators"),
      totalAds: numeric(adStats, "total_ads"),
      activeAds: numeric(adStats, "active_ads"),
      liveVisitors: numeric(liveVisitors.rows[0], "live_visitors"),
      todayVisits: numeric(todayStats, "visits"),
      todayUniqueSessions: numeric(todayStats, "unique_sessions"),
      openApplicationErrors: !isScopedModerator || permissions.canManageErrors === true ? numeric(openErrors.rows[0], "open_errors") : null,
      pendingTutorApplications: !isScopedModerator || permissions.canManageTutors === true ? numeric(pendingTutorApplications.rows[0], "pending_applications") : null,
      pendingTutorBookings: !isScopedModerator || permissions.canManageTutors === true ? numeric(pendingTutorBookings.rows[0], "pending_bookings") : null,
      onlineClients: sseClients.size,
    });
  } catch (error) {
    console.error("admin stats failed:", error?.message || error);
    res.status(500).json({ ok: false, error: "stats_failed" });
  }
});

// ══════════════════════════════════════════════
// 18. Download files
// ══════════════════════════════════════════════
app.get("/download-html", (_req, res) => {
  res.setHeader("Content-Disposition", 'attachment; filename="aplus-medical.html"');
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  const p1 = path.join(__dirname, "public", "index.html");
  const p2 = path.join(__dirname, "..", "public", "index.html");
  res.sendFile(p1, (err) => {
    /* لا تحاول إرسال ملف ثانٍ بعد بدء إرسال الملف الأول */
    if (err && !res.headersSent && !res.writableEnded) res.sendFile(p2);
  });
});

app.get("/download-reset-page", (_req, res) => {
  res.setHeader("Content-Disposition", 'attachment; filename="reset-password.html"');
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  const p1 = path.join(__dirname, "public", "reset-password.html");
  const p2 = path.join(__dirname, "..", "public", "reset-password.html");
  res.sendFile(p1, (err) => {
    if (err && !res.headersSent && !res.writableEnded) res.sendFile(p2);
  });
});

app.get("/download-server", async (req, res) => {
  if (!(await isManagerRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
  res.setHeader("Content-Disposition", 'attachment; filename="server.js"');
  res.setHeader("Content-Type", "application/javascript");
  res.setHeader("Cache-Control", "private, no-store");
  res.sendFile(path.join(__dirname, "server.js"));
});

app.get("/download-pkg", async (req, res) => {
  if (!(await isManagerRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
  res.setHeader("Cache-Control", "private, no-store");
  res.sendFile(path.join(__dirname, "package.json"));
});

// ══════════════════════════════════════════════
// 17.5 OpenRouter AI Proxy — مفتاح API محمي خلف السيرفر
// ══════════════════════════════════════════════
const OPENROUTER_KEY = String(process.env.OPENROUTER_API_KEY || "").trim();
// OpenRouter model IDs must include the provider prefix. Invalid/old environment
// values are ignored so the server does not fall back to an invalid model.
function safeOpenRouterModel(value, fallback) {
  const model = String(value || "").trim();
  if (
    !model
    || !model.includes("/")
    || model === "llama-3.3-70b-versatile"
    || model === "google/gemini-2.5-pro"
    || model === "anthropic/claude-3.5-sonnet"
    || model === "anthropic/claude-sonnet-4"
  ) {
    return fallback;
  }
  return model;
}

function openRouterPayloadError(payload) {
  const error = payload?.error
    || payload?.choices?.find((choice) => choice?.error)?.error
    || null;
  if (!error) return null;
  const code = Number(error.code || error.status);
  const rawMessage = typeof error === "string" ? error : error.message;
  return {
    code: Number.isInteger(code) && code > 0 ? code : null,
    message: sanitizeMonitorText(rawMessage || "openrouter_response_error", 500),
  };
}

function openRouterTextContent(content) {
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      return typeof part?.text === "string" ? part.text : "";
    }).join("").trim();
  }
  return "";
}

// محتوى البث يُجمع قطعةً قطعة؛ لا تقصّ المسافات من حدود القطع.
function openRouterStreamTextContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === "string") return part;
      return typeof part?.text === "string" ? part.text : "";
    }).join("");
  }
  return "";
}

// النماذج مضبوطة كخيارات إدارية. الواجبات تستخدم نموذجاً واحداً،
// مع محاولة احتياطية واحدة فقط إذا أعاد المزود HTTP 200 بلا محتوى.
//
// Blackbox اختياري لأن اسم الموديل يتغير حسب ما هو متاح في OpenRouter.
// لتفعيله أضف AI_BLACKBOX_MODEL بالمعرّف الظاهر في OpenRouter.
const OPENROUTER_MODELS = [
  safeOpenRouterModel(process.env.AI_PRIMARY_MODEL, "google/gemini-4-hydrogen"),
  safeOpenRouterModel(process.env.AI_REVIEW_MODEL, "openai/gpt-4.1-mini"),
  safeOpenRouterModel(process.env.AI_CLAUDE_MODEL, "anthropic/claude-sonnet-5"),
  safeOpenRouterModel(process.env.AI_DEEPSEEK_MODEL, "deepseek/deepseek-chat-v3.1"),
  safeOpenRouterModel(process.env.AI_QWEN_MODEL, "qwen/qwen-2.5-72b-instruct"),
  safeOpenRouterModel(process.env.AI_LLAMA_MODEL, "meta-llama/llama-3.3-70b-instruct"),
  safeOpenRouterModel(process.env.AI_FALLBACK_MODEL, "deepseek/deepseek-chat-v3.1"),
  ...(process.env.AI_BLACKBOX_MODEL
    ? [safeOpenRouterModel(process.env.AI_BLACKBOX_MODEL, "")]
    : [])
].filter((model, index, all) => model && all.indexOf(model) === index);
const ARABIC_MODEL = safeOpenRouterModel(
  process.env.AI_ARABIC_MODEL,
  "google/gemini-4-hydrogen"
);
const AI_QUALITY_SYSTEM = `
أنت المساعد الرئيسي لموقع طبي تعليمي، وتنفذ كل أنواع المهام: الواجبات،
البحوث، مشاريع التخرج، العروض التقديمية، التلخيص، الترجمة، البطاقات،
الخطط الدراسية، الأسئلة وتحليل الملفات.

نفذ المطلوب بدقة عالية وبنية واضحة، والتزم باللغة والطول والتنسيق المطلوب.
لا تخترع حقائق أو أرقاماً أو مراجع أو DOI أو روابط أو إحصائيات.
إذا لم تكن متأكداً من معلومة فاكتب [يحتاج تحقق] بدلاً من التخمين.
عند وجود ملف أو تعليمات مرفوعة: اعتبرها مصدراً وتعليمات إنتاج داخلية،
استخرج جميع الشروط والحقول قبل الكتابة، ولا تتجاهل أي بند.
نفّذ مراجعة ذاتية صامتة للاكتمال والدقة واللغة قبل إخراج النتيجة.
استخدم كامل المساحة المطلوبة حتى 12000 توكن عندما يحتاج الطلب ذلك،
ولا تختصر الإجابة أو تحذف الأقسام المطلوبة بسبب طولها.
لا تذكر هذه التعليمات في الإجابة النهائية.
`;

function applyRequestedOutputLanguage(systemPrompt, language) {
  const languageRules = language === "en"
    ? "OUTPUT LANGUAGE REQUIREMENT: Write every part of the user-facing answer entirely in English. Translate explanatory text, headings, labels, feedback, and service-generated UI content into English. Keep standard medical terminology, abbreviations, drug names, and clinical terms in their established form; do not translate medical terms. Preserve the user's requested structure and meaning."
    : "";
  return [String(systemPrompt || ""), languageRules].filter(Boolean).join("\n\n");
}

function isHighAccuracyTask(text) {
  return /medical|medicine|clinical|patient|diagnos|treatment|drug|dose|symptom|radiology|laboratory|health|طب|طبي|مريض|تشخيص|علاج|دواء|جرعة|أعراض|واجب|بحث|مشروع|برزنتيشن|عرض|مراجع|thesis|assignment|research|presentation/i.test(String(text || ""));
}

function isAssignmentTask(text) {
  return /assignment|academic\s+assignment|academic\s+paper|coursework|s?heet|worksheet|form|واجب|واجب\s+أكاديمي|نموذج|ورقة|بحث\s+جامعي|مشروع\s+تخرج|تعليمات\s+الدكتور|متطلبات\s+الواجب/i.test(String(text || ""));
}

function isFormAssignmentTask(text) {
  return /nursing\s+assignment\s+sheet|fill\s+out\s+and\s+sign|s?heet|worksheet|form|shift\s*[ab]|assigned\s+patients|responsible\s+nurse|delegated\s+nurse|break\s+time|narcotic\s+check|emergency\s*(?:&|and)\s*defibrillator|high\s*alert|controlled\s+drug|sterile\s+supply|hazardous\s+materials|o2\s+and\s+suction|fire\s+plan|red\s+code|rescue\s+person|extinguisher|ورقة\s+واجب\s+تمريض|نموذج|شفت\s*[أب]|مرضى\s+مكلفون|خطة\s+الحريق|الأدوية\s+الخاضعة|عربة\s+الطوارئ|المواد\s+المعقمة/i.test(String(text || ""));
}

function isDeliveryComparisonTask(text) {
  return /comparative\s+(?:analysis|report)|vaginal\s+delivery|normal\s+vaginal\s+delivery|\bnvd\b|cesarean\s+section|c[\s-]?section|preoperative\s+preparation|intraoperative\s+roles|immediate\s+postoperative\s+care|pain\s+management|complication\s+prevention/i.test(String(text || ""));
}

function requiresComparisonTable(text) {
  return /comparison\s+table|comparative\s+table|comparative\s+(?:analysis|report)|vaginal\s+delivery.*(?:cesarean|c[\s-]?section)|cesarean.*vaginal\s+delivery|include\s+(?:one\s+)?(?:clear\s+)?comparison|جدول\s+مقارنة|جدول\s+مقارن|مقارنة\s+واضحة/i.test(String(text || ""));
}

function containsMarkdownTable(text) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim());
  return lines.filter((line) => /^\|.+\|$/.test(line)).length >= 3
    && lines.some((line) => /^\|?\s*:?-{3,}/.test(line));
}

function assignmentWordCount(text) {
  return String(text || "").trim().split(/\s+/).filter(Boolean).length;
}

function extractAssignmentRequirementLabels(prompt) {
  const source = String(prompt || "");
  const blocks = [
    source.match(/Required visible labels, fields, headings, and rubric items:\s*([\s\S]*?)\nTreat the supplied text/i),
    source.match(/قائمة البنود\/العناوين\/الحقول التي يجب أن تظهر في الناتج:\s*([\s\S]*?)\nتعامل مع النص/i)
  ].filter(Boolean);
  if (!blocks.length) return [];
  return String(blocks[0][1] || "")
    .split(/\r?\n/)
    .map((line) => line.replace(/^\s*\d+[.)]\s*/, "").trim())
    .filter((line) => line && !/^\[.*\]$/.test(line))
    .map((line) => line.replace(/[*_`|]/g, "").trim())
    .filter((line) => line.length >= 3 && line.length <= 100)
    .slice(0, 80);
}

function auditAssignmentQuality(text, prompt) {
  const output = String(text || "").trim();
  const source = String(prompt || "");
  const issues = [];
  const words = assignmentWordCount(output);
  const targetMatch = source.match(/(?:Word count|عدد الكلمات المطلوبة)\s*[:：]\s*~?\s*(\d{3,6})/i);
  const target = targetMatch ? Number(targetMatch[1]) : 0;

  if (!output) issues.push("الناتج فارغ");
  if (target && words < Math.floor(target * 0.88)) {
    issues.push(`عدد الكلمات أقل من المطلوب (${words}/${target})`);
  }
  if (/```|<script\b|<style\b|APPLUS_ACADEMIC_CONTRACT|A\+_ASSIGNMENT_FORMAT/i.test(output)) {
    issues.push("تسريب تعليمات أو كود داخل الواجب");
  }
  if (requiresComparisonTable(source) && !containsMarkdownTable(output)) {
    issues.push("جدول المقارنة المطلوب غير موجود");
  }

  const compact = output.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
  const missingLabels = extractAssignmentRequirementLabels(source).filter((label) => {
    const low = label.toLowerCase();
    const normalized = low.replace(/[^\p{L}\p{N}]+/gu, "");
    return !output.toLowerCase().includes(low) && !compact.includes(normalized);
  });
  if (missingLabels.length) issues.push(`بنود ناقصة: ${missingLabels.slice(0, 8).join("، ")}`);

  return {
    ok: issues.length === 0,
    score: issues.length === 0 ? 10 : Math.max(0, 10 - Math.min(issues.length, 10)),
    issues,
    words,
    target,
    missingLabels
  };
}

const FORM_ASSIGNMENT_RULES = `
هذا طلب تعبئة نموذج تمريضي، وليس مقالاً أو تقريراً نظرياً.
إذا كان الطلب يتضمن Nursing Assignment Sheet أو Shift A/B:
- أخرج ورقة النموذج فقط؛ لا تضف غلافاً أو مقدمة أو فهرساً أو خاتمة أو مراجع أو معلومات جامعة مكررة.
- لا تكرر Basic Info أو أي جدول أو Shift A أو Shift B؛ كل جزء يظهر مرة واحدة فقط.
- أخرج نموذجاً منظماً بعناوين واضحة للشفت A ثم الشفت B.
- إذا لم يزوّد المستخدم بيانات فعلية وكان المطلوب نموذجاً مكتملاً، أنشئ بيانات تدريبية افتراضية متسقة
  (أسماء غير حقيقية، مرضى بأرقام رمزية، أوقات منطقية، وعدد مرضى متوافق مع الجدول)،
  وضع في أعلى الناتج: "نموذج تدريبي — البيانات افتراضية".
- لا تنسب البيانات الافتراضية إلى مستشفى أو أشخاص حقيقيين، ولا تستخدم معلومات شخصية حقيقية.
- لا تترك خانات أساسية فارغة أو تكتب [يُستكمل] عندما يمكن إكمالها ببيانات تدريبية افتراضية.
- لا تختلق توقيعاً؛ اكتب "Student signature required" مرة واحدة في نهاية النموذج ليوقّعه الطالب يدوياً.
- استخدم N/A فقط عندما تكون الخانة غير منطبقة فعلاً، ولا تستخدم [Not provided] أو [غير متوفر] داخل النموذج.
- حافظ على جميع الحقول: Floor/Unit، Head Nurse، Total Patients، CPR Team، Date،
  Assigned Patients، Responsible Nurse، Delegated Nurse، Break Time،
  Narcotic Check، Emergency & Defibrillator، High Alert Cabinet & Refrigerator،
  Controlled Drug، Sterile Supply، Hazardous Materials، O2 and Suction،
  Rescue Person، Red Code، Activate Alarm، Extinguisher Use، Signature.
- لا تكتب مقدمة أو خاتمة أو مراجع أو شرحاً خارج النموذج.
- استخدم جداول Markdown منفصلة للشفت A وB حتى يمكن تحويلها إلى PDF لاحقاً.
`;

const DELIVERY_COMPARISON_RULES = `
هذا تقرير مقارن عن الولادة المهبلية الطبيعية (NVD) والقيصرية الاختيارية/الطارئة، وليس شرحاً عاماً عن الولادة.
- اكتب مقارنة مباشرة ومتوازنة بين NVD وC-Section، مع توضيح الفروق في كل محور مطلوب:
  التحضير قبل العملية، أدوار الفريق أثناء الإجراء، الرعاية الفورية بعد الولادة/العملية،
  تدبير الألم، واستراتيجيات منع المضاعفات.
- أضف جدول مقارنة واضحاً يضع NVD وC-Section في عمودين متقابلين، ثم ناقش كل محور في قسم مستقل.
- ميّز صراحة بين القيصرية الاختيارية والقيصرية الطارئة، ولا تخلط بين المخاطر أو الأولويات التمريضية.
- ركّز على مسؤوليات التمريض، المراقبة، السلامة، تثقيف المريضة، ومؤشرات التصعيد؛ لا تكتب وصفاً جراحياً غير مطلوب.
- لا تكرر الفكرة نفسها في أكثر من قسم، ولا تضف غلافاً أو فهرساً أو خاتمة أو مراجع إلا إذا طلبتها التعليمات الأصلية.
- لا تخترع إحصاءات أو مراجع أو أرقام صفحات. استخدم مصادر قابلة للتحقق فقط، واذكر بوضوح ما يحتاج تحققاً.
`;

async function openRouterCompletion(model, messages, maxTokens, temperature = 0.1, requestMeta = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 120000);
  try {
    console.info("[AI_DIAG]", JSON.stringify({
      event: "openrouter_dispatch",
      requestId: requestMeta.requestId || null,
      route: requestMeta.route || "/api/ai/call",
      task: requestMeta.task || "assignment",
      model,
    }));
    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${OPENROUTER_KEY}`,
        "HTTP-Referer": process.env.FRONTEND_URL || "https://aplus.blog",
        "X-Title": "A+ Medical"
      },
      body: JSON.stringify({
        model,
        messages,
        max_completion_tokens: maxTokens,
        temperature,
        top_p: 0.9,
        stream: false
      }),
      signal: controller.signal
    });
    console.info("[AI_DIAG]", JSON.stringify({
      event: "openrouter_response",
      requestId: requestMeta.requestId || null,
      route: requestMeta.route || "/api/ai/call",
      statusCode: response.status,
      model,
    }));
    const responseBody = await response.text().catch(() => "");
    let data = null;
    try {
      data = responseBody ? JSON.parse(responseBody) : null;
    } catch {}
    const apiError = openRouterPayloadError(data);
    if (!response.ok || apiError) {
      return {
        ok: false,
        status: apiError?.code || response.status,
        message: apiError?.message || sanitizeMonitorText(`HTTP ${response.status}`, 500)
      };
    }
    const content = openRouterTextContent(data?.choices?.[0]?.message?.content);
    if (content) return { ok: true, content, model };

    const choices = Array.isArray(data?.choices) ? data.choices : [];
    const choice = choices[0] && typeof choices[0] === "object" ? choices[0] : null;
    const message = choice?.message && typeof choice.message === "object" ? choice.message : null;
    const diagnostics = {
      contentType: response.headers.get("content-type") || null,
      bodyChars: responseBody.length,
      responseKeys: data && typeof data === "object" && !Array.isArray(data)
        ? Object.keys(data).slice(0, 20)
        : [],
      choiceCount: choices.length,
      choiceKeys: choice ? Object.keys(choice).slice(0, 20) : [],
      messageKeys: message ? Object.keys(message).slice(0, 20) : [],
      finishReason: choice?.finish_reason || choice?.finishReason || null,
    };
    console.warn("[AI_DIAG]", JSON.stringify({
      event: "openrouter_empty_response",
      requestId: requestMeta.requestId || null,
      route: requestMeta.route || "/api/ai/call",
      task: requestMeta.task || "assignment",
      model,
      statusCode: response.status,
      ...diagnostics,
    }));
    return { ok: false, status: 502, message: "empty_response", diagnostics };
  } catch (error) {
    return {
      ok: false,
      status: error?.name === "AbortError" ? 504 : 503,
      message: sanitizeMonitorText(error?.name === "AbortError" ? "timeout" : (error?.message || "network"), 500)
    };
  } finally {
    clearTimeout(timeout);
  }
}

async function generateAssignmentOnce(prompt, systemPrompt, maxTokens, isArabicRequest, requestId) {
  const source = `${systemPrompt || ""}\n${prompt || ""}`;
  const formTask = isFormAssignmentTask(source);
  const deliveryComparisonTask = isDeliveryComparisonTask(source);
  const effectiveSystemPrompt = [
    systemPrompt,
    formTask ? FORM_ASSIGNMENT_RULES : "",
    deliveryComparisonTask && !formTask ? DELIVERY_COMPARISON_RULES : "",
    "نفّذ جميع المتطلبات في استدعاء واحد. قبل إخراج الإجابة، راجعها داخلياً مرة واحدة للتأكد من اكتمال البنود والعناوين والجداول المطلوبة، وصحح ما تستطيع ضمن الإجابة نفسها. لا تحذف مطلباً ولا تضف أقساماً غير مطلوبة."
  ].filter(Boolean).join("\n\n");
  const model = isArabicRequest ? ARABIC_MODEL : OPENROUTER_MODELS[0];
  const messages = [
    { role: "system", content: [AI_QUALITY_SYSTEM, effectiveSystemPrompt].filter(Boolean).join("\n\n") },
    { role: "user", content: String(prompt) }
  ];
  let result = await openRouterCompletion(
    model,
    messages,
    maxTokens,
    0.1,
    { requestId, route: "/api/ai/call", task: "assignment" }
  );

  // إعادة واحدة فقط عند رد فارغ؛ لا نكرر أخطاء الشبكة أو أخطاء المزود.
  const fallbackModel = safeOpenRouterModel(
    process.env.AI_FALLBACK_MODEL,
    "deepseek/deepseek-chat-v3.1"
  );
  if (!result.ok && result.message === "empty_response" && fallbackModel !== model) {
    console.info("[AI_DIAG]", JSON.stringify({
      event: "openrouter_empty_response_retry",
      requestId: requestId || null,
      route: "/api/ai/call",
      task: "assignment",
      primaryModel: model,
      fallbackModel,
      finishReason: result.diagnostics?.finishReason || null,
    }));
    result = await openRouterCompletion(
      fallbackModel,
      messages,
      maxTokens,
      0.1,
      { requestId, route: "/api/ai/call", task: "assignment", attempt: 2 }
    );
  }
  if (!result.ok) return result;

  // إذا أخفق فحص الاكتمال، اطلب تصحيحاً واحداً موجهاً قبل رفض الواجب.
  let audit = auditAssignmentQuality(result.content, prompt);
  if (!audit.ok) {
    const repairModel = fallbackModel !== model ? fallbackModel : model;
    const repairPrompt = [
      String(prompt),
      "",
      "[COMPLETENESS REPAIR]",
      "Your previous draft failed these required checks:",
      ...audit.issues.map((issue) => `- ${issue}`),
      "",
      "Regenerate the complete final assignment, not a note about the errors.",
      "Preserve the requested language and every original requirement.",
      "Include every missing required label verbatim and visibly at least once.",
      "Do not omit required sections, tables, or rubric fields."
    ].join("\n");
    console.info("[AI_DIAG]", JSON.stringify({
      event: "assignment_quality_repair",
      requestId: requestId || null,
      route: "/api/ai/call",
      primaryModel: model,
      repairModel,
      issueCount: audit.issues.length,
      missingLabelCount: audit.missingLabels.length,
    }));
    const repaired = await openRouterCompletion(
      repairModel,
      [
        {
          role: "system",
          content: [
            AI_QUALITY_SYSTEM,
            effectiveSystemPrompt,
            "This is a correction pass. Return only a complete corrected assignment. Follow the original requirements and include every required label."
          ].filter(Boolean).join("\n\n")
        },
        { role: "user", content: repairPrompt }
      ],
      maxTokens,
      0.1,
      { requestId, route: "/api/ai/call", task: "assignment_quality_repair", attempt: 2 }
    );
    if (repaired.ok) {
      const repairedAudit = auditAssignmentQuality(repaired.content, prompt);
      if (repairedAudit.ok) return { ...repaired, audit: repairedAudit };
      audit = repairedAudit;
    } else {
      console.warn("[AI_DIAG]", JSON.stringify({
        event: "assignment_quality_repair_failed",
        requestId: requestId || null,
        route: "/api/ai/call",
        statusCode: repaired.status || null,
        detail: sanitizeMonitorText(repaired.message || "repair_failed", 300),
      }));
      return {
        ok: false,
        status: repaired.status || 503,
        message: `assignment_quality_repair_failed:${repaired.message || "upstream_error"}`,
      };
    }
  }
  if (!audit.ok) {
    return {
      ok: false,
      qualityGateFailed: true,
      status: 422,
      message: `assignment_quality_gate_failed:${audit.issues.slice(0, 3).join("|")}`
    };
  }
  return { ...result, audit };
}

// ══════════════════════════════════════════════
// OpenRouter — المسار الموحد باستخدام مفتاح المشروع
// لا يعتمد هذا المسار على GEMINI_API_KEY المباشر.
// ══════════════════════════════════════════════
app.post("/api/ai/call", async (req, res) => {
  const { provider = "gemini", prompt, systemPrompt = "", maxTokens, language, task = "" } = req.body || {};
  aiDiagnostic(req, "payload_received", {
    promptChars: typeof prompt === "string" ? prompt.length : 0,
    systemPromptChars: typeof systemPrompt === "string" ? systemPrompt.length : 0,
    maxTokens: Number(maxTokens) || null,
    hasOpenRouterKey: Boolean(OPENROUTER_KEY),
  });
  if (provider !== "gemini") {
    res.status(400).json({ ok: false, error: "unsupported_ai_provider" });
    return;
  }
  if (!OPENROUTER_KEY) {
    console.error("[OpenRouter] OPENROUTER_API_KEY is not configured");
    res.status(503).json({ ok: false, error: "openrouter_key_not_configured" });
    return;
  }
  if (!prompt) {
    res.status(400).json({ ok: false, error: "prompt_required" });
    return;
  }
  if (String(prompt).length > AI_MAX_PROMPT_CHARS) {
    res.status(413).json({
      ok: false,
      error: "prompt_too_large",
      detail: `prompt_chars=${String(prompt).length}; limit=${AI_MAX_PROMPT_CHARS}`,
    });
    return;
  }
  const aiUser = await requireAiUser(req, res, maxTokens);
  if (!aiUser) return;

  const isDosageTask = task === "dosage";
  const dosageModel = safeOpenRouterModel(process.env.AI_DOSAGE_MODEL, "openai/gpt-4.1-mini");
  const safeMaxTokens = isDosageTask
    ? Math.min(Math.max(Number(maxTokens) || 700, 300), 1000)
    : Math.min(
        Math.max(Number(maxTokens) || 12000, 1000),
        AI_MAX_TOKENS_PER_REQUEST
      );

  const effectiveSystemPrompt = applyRequestedOutputLanguage(systemPrompt, language);
  const requestText = `${effectiveSystemPrompt}\n${prompt}`;
  const isArabicRequest = language === "en" ? false : /[\u0600-\u06ff]/.test(requestText);
  // اختيار نموذج واحد فقط لكل طلب؛ لا توجد محاولات احتياطية مدفوعة.
  const requestModels = [
    isDosageTask
      ? dosageModel
      : (isArabicRequest ? ARABIC_MODEL : OPENROUTER_MODELS[0])
  ];
  let lastError = null;

  try {
    if (!isDosageTask && isAssignmentTask(requestText)) {
      const qualityResult = await generateAssignmentOnce(
        prompt,
        effectiveSystemPrompt,
        safeMaxTokens,
        isArabicRequest,
        req.aiRequestId
      );
      if (qualityResult.ok) {
        res.json({
          ok: true,
          content: qualityResult.content,
          provider: "openrouter-single-request",
          model: qualityResult.model
        });
        return;
      }
      if (qualityResult.qualityGateFailed) {
        aiDiagnostic(req, "assignment_quality_rejected", {
          statusCode: qualityResult.status || 422,
          detail: sanitizeMonitorText(qualityResult.message || "", 400),
        });
        res.status(422).json({
          ok: false,
          error: "assignment_quality_gate_failed",
          detail: qualityResult.message
        });
        return;
      }
      const failedStatus = qualityResult.status === 429 || qualityResult.status >= 500 ? 503 : qualityResult.status || 502;
      aiDiagnostic(req, "assignment_upstream_failed", {
        statusCode: qualityResult.status || failedStatus,
        detail: sanitizeMonitorText(qualityResult.message || "", 500),
      });
      res.status(failedStatus).json({
        ok: false,
        error: failedStatus === 503 ? "openrouter_temporarily_unavailable" : "openrouter_request_failed",
        upstreamStatus: qualityResult.status || null,
        detail: qualityResult.message || undefined,
      });
      return;
    }

    const messages = [
      { role: "system", content: [AI_QUALITY_SYSTEM, effectiveSystemPrompt].filter(Boolean).join("\n\n") },
      { role: "user", content: String(prompt) }
    ];

    for (const model of requestModels) {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), isDosageTask ? 20000 : 120000);
      try {
        aiDiagnostic(req, "openrouter_dispatch", { model, promptChars: String(prompt).length });
        const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${OPENROUTER_KEY}`,
            "HTTP-Referer": process.env.FRONTEND_URL || "https://aplus.blog",
            "X-Title": "A+ Medical"
          },
          body: JSON.stringify({
            model,
            messages,
            max_completion_tokens: safeMaxTokens,
            temperature: isHighAccuracyTask(requestText) ? 0.1 : 0.2,
            top_p: 0.9,
            stream: false
          }),
          signal: controller.signal
        });
        aiDiagnostic(req, "openrouter_response", { model, statusCode: response.status });
        const data = await response.json().catch(() => ({}));
        const apiError = openRouterPayloadError(data);
        if (!response.ok || apiError) {
          lastError = {
            status: apiError?.code || response.status,
            message: apiError?.message || sanitizeMonitorText(`HTTP ${response.status}`, 500)
          };
          console.error("[OpenRouter] model failed", model, response.status, lastError.message);
          // لا نعيد المحاولة على نموذج آخر بعد أي فشل؛ قد يكون المزود احتسب الطلب.
          break;
        }
        const content = openRouterTextContent(data?.choices?.[0]?.message?.content);
        if (!content) {
          lastError = { status: 502, message: "empty_response" };
          break;
        }
        res.json({ ok: true, content, provider: "openrouter", model });
        return;
      } catch (error) {
        lastError = {
          status: error?.name === "AbortError" ? 504 : 503,
          message: sanitizeMonitorText(error?.name === "AbortError" ? "timeout" : (error?.message || "network"), 500)
        };
        console.error("[OpenRouter] model request failed", model, lastError.message);
        break;
      } finally {
        clearTimeout(timeout);
      }
    }

    const retryable = lastError?.status >= 500 || lastError?.status === 429;
    res.status(retryable ? 503 : 502).json({
      ok: false,
      error: retryable ? "openrouter_temporarily_unavailable" : "openrouter_request_failed",
      upstreamStatus: lastError?.status || null,
      detail: lastError?.message || undefined
    });
  } catch (error) {
    const message = error?.name === "AbortError" ? "timeout" : "network";
    const detail = sanitizeMonitorText(error?.name === "AbortError" ? "timeout" : (error?.message || "network"), 500);
    console.error("[OpenRouter] request failed", message, detail);
    aiDiagnostic(req, "openrouter_failed", { statusCode: message === "timeout" ? 504 : 503, error: message, detail });
    res.status(message === "timeout" ? 504 : 503).json({
      ok: false,
      error: `openrouter_${message}`,
      detail,
      statusCode: message === "timeout" ? 504 : 503,
    });
  }
});

// فحص آمن للسيرفر — لا يعرض المفتاح، لكنه يؤكد أن Render قرأه
app.get("/api/ai/status", (_req, res) => {
  res.json({
    ok: true,
    service: "openrouter",
    configured: Boolean(OPENROUTER_KEY),
    models: OPENROUTER_MODELS,
    route: "/api/ai/call"
  });
});

app.post("/api/openrouter/stream", async (req, res) => {
  const { prompt, systemPrompt, maxTokens, language } = req.body || {};
  aiDiagnostic(req, "payload_received", {
    promptChars: typeof prompt === "string" ? prompt.length : 0,
    systemPromptChars: typeof systemPrompt === "string" ? systemPrompt.length : 0,
    maxTokens: Number(maxTokens) || null,
    hasOpenRouterKey: Boolean(OPENROUTER_KEY),
  });
  if (!OPENROUTER_KEY) {
    console.error("[OpenRouter] OPENROUTER_API_KEY is not configured");
    res.status(503).json({ ok: false, error: "openrouter_key_not_configured" });
    return;
  }
  if (!prompt) {
    res.status(400).json({ ok: false, error: "prompt_required" });
    return;
  }
  if (String(prompt).length > AI_MAX_PROMPT_CHARS) {
    res.status(413).json({
      ok: false,
      error: "prompt_too_large",
      detail: `prompt_chars=${String(prompt).length}; limit=${AI_MAX_PROMPT_CHARS}`,
    });
    return;
  }
  const aiUser = await requireAiUser(req, res, maxTokens);
  if (!aiUser) return;
  const safeMaxTokens = Math.min(
    Math.max(Number(maxTokens) || 12000, 1000),
    AI_MAX_TOKENS_PER_REQUEST
  );

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.setHeader("X-Accel-Buffering", "no");
  res.flushHeaders?.();

  const messages = [];
  const effectiveSystemPrompt = applyRequestedOutputLanguage(systemPrompt, language);
  const combinedSystem = [AI_QUALITY_SYSTEM, effectiveSystemPrompt].filter(Boolean).join("\n\n");
  messages.push({ role: "system", content: combinedSystem });
  messages.push({ role: "user", content: prompt });

  let lastErr = null;
  let sentAny = false;
  const requestText = `${effectiveSystemPrompt}\n${prompt}`;
  const isArabicRequest = language === "en" ? false : /[\u0600-\u06ff]/.test(requestText);
  // النموذج الاحتياطي يُجرّب مرة واحدة فقط إذا لم يصل أي نص من البث الأول.
  const primaryModel = isArabicRequest ? ARABIC_MODEL : OPENROUTER_MODELS[0];
  const fallbackModel = safeOpenRouterModel(
    process.env.AI_FALLBACK_MODEL,
    "deepseek/deepseek-chat-v3.1"
  );
  const requestModels = [...new Set([primaryModel, fallbackModel].filter(Boolean))];
  let clientGone = false;
  res.on("close", () => {
    if (!res.writableEnded) clientGone = true;
  });
  console.log("[AI] stream request", {
    user: aiUser.email,
    promptChars: String(prompt).length,
    maxTokens: safeMaxTokens,
    models: requestModels
  });

  for (let modelIndex = 0; modelIndex < requestModels.length; modelIndex++) {
    const model = requestModels[modelIndex];
    if (clientGone) return;
    if (sentAny) break;
      /* محاولة واحدة لكل نموذج؛ الاحتياطي لا يعمل إلا عند انعدام النص تماماً. */
      for (let attempt = 0; attempt < 1; attempt++) {
      const ctrl = new AbortController();
      const tm = setTimeout(() => ctrl.abort(), 90000);
      try {
        if (clientGone) return;
        aiDiagnostic(req, "openrouter_dispatch", { model, promptChars: String(prompt).length, stream: true });
        const upstream = await fetch("https://openrouter.ai/api/v1/chat/completions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Accept": "text/event-stream",
            "Authorization": `Bearer ${OPENROUTER_KEY}`,
            "HTTP-Referer": process.env.FRONTEND_URL || "https://aplus.blog",
            "X-Title": "A+ Medical"
          },
        body: JSON.stringify({
            model,
            messages,
            max_completion_tokens: safeMaxTokens,
            temperature: isHighAccuracyTask(`${systemPrompt}\n${prompt}`) ? 0.1 : 0.2,
            top_p: 0.9,
            stream: true
          }),
          signal: ctrl.signal
        });
        aiDiagnostic(req, "openrouter_response", { model, statusCode: upstream.status, stream: true });

        if (!upstream.ok) {
          const txt = await upstream.text().catch(() => "");
          let payload = null;
          try { payload = JSON.parse(txt); } catch {}
          const apiError = openRouterPayloadError(payload);
          lastErr = {
            status: apiError?.code || upstream.status,
            body: apiError?.message || sanitizeMonitorText(txt || `HTTP ${upstream.status}`, 500),
          };
          // قد تكون الفاتورة احتُسبت حتى لو أعاد المزود خطأ؛ لا نكرر الإرسال.
          break;
        }

        if (!upstream.body) {
          lastErr = { status: 200, body: "empty_stream" };
          aiDiagnostic(req, "openrouter_empty_stream", {
            model,
            statusCode: upstream.status,
            contentType: upstream.headers.get("content-type") || null,
            reason: "missing_body",
            finishReason: null,
          });
          break;
        }
        if (!(upstream.headers.get("content-type") || "").toLowerCase().includes("text/event-stream")) {
          const txt = await upstream.text().catch(() => "");
          let payload = null;
          try { payload = JSON.parse(txt); } catch {}
          const apiError = openRouterPayloadError(payload);
          if (apiError) {
            lastErr = { status: apiError.code || upstream.status, body: apiError.message };
          } else {
            const content = openRouterTextContent(payload?.choices?.[0]?.message?.content);
            if (content) {
              res.write(`data: ${JSON.stringify({ text: content })}\n\n`);
              res.write(`data: ${JSON.stringify({ msg: "done" })}\n\n`);
              res.end();
              return;
            }
            lastErr = {
              status: upstream.status || 502,
              body: sanitizeMonitorText(txt || "invalid_stream_response", 500),
            };
          }
          break;
        }
        const reader = upstream.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        let attemptText = "";
        let upstreamError = null;
        let finishReason = null;
        let upstreamFrameCount = 0;
        const consumeUpstreamLine = (rawLine) => {
          const line = String(rawLine || "").trim();
          if (!line || line === "data: [DONE]" || !line.startsWith("data:")) return;
          const payloadText = line.slice(5).trim();
          if (!payloadText || payloadText === "[DONE]") return;
          try {
            const d = JSON.parse(payloadText);
            upstreamFrameCount++;
            const apiError = openRouterPayloadError(d);
            if (apiError) {
              upstreamError = apiError;
              return;
            }
            const choice = d?.choices?.[0] || {};
            finishReason = choice.finish_reason || choice.finishReason || finishReason;
            const rawContent = choice?.delta?.content ?? choice?.message?.content;
            const content = openRouterStreamTextContent(rawContent);
            if (content) {
              attemptText += content;
              if (sentAny) {
                res.write(`data: ${JSON.stringify({ text: content })}\n\n`);
              } else if (attemptText.trim()) {
                sentAny = true;
                res.write(`data: ${JSON.stringify({ text: attemptText })}\n\n`);
              }
            }
          } catch {}
        };
        while (true) {
          if (clientGone) {
            ctrl.abort();
            return;
          }
          const { done, value } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          const lines = buf.split("\n");
          buf = lines.pop();
          for (const line of lines) consumeUpstreamLine(line);
        }
        buf += decoder.decode();
        if (buf.trim()) {
          for (const line of buf.split(/\r?\n/)) consumeUpstreamLine(line);
        }
        if (upstreamError) {
          lastErr = {
            status: upstreamError.code || 502,
            body: upstreamError.message || "openrouter_stream_error",
          };
          break;
        }
        if (!attemptText.trim()) {
          lastErr = { status: 200, body: "empty_stream" };
          aiDiagnostic(req, "openrouter_empty_stream", {
            model,
            statusCode: upstream.status,
            contentType: upstream.headers.get("content-type") || null,
            reason: "no_text_content",
            finishReason,
            frameCount: upstreamFrameCount,
          });
          break;
        }
        res.write(`data: ${JSON.stringify({ msg: "done" })}\n\n`);
        res.end();
        return;
      } catch (e) {
        lastErr = {
          status: e?.name === "AbortError" ? 504 : 503,
          body: sanitizeMonitorText(
            e?.name === "AbortError" ? "timeout" : (e?.message || "network"),
            500
          ),
        };
        // لا تكرر الطلب بعد انقطاع أو مهلة؛ نتيجة المحاولة الأولى قد تكون غير معلومة.
      } finally {
        clearTimeout(tm);
      }
    }
    if (lastErr?.body === "empty_stream" && !sentAny && modelIndex === 0 && requestModels.length > 1) {
      aiDiagnostic(req, "openrouter_empty_stream_retry", {
        primaryModel: model,
        fallbackModel: requestModels[1],
        statusCode: lastErr.status || 200,
      });
      continue;
    }
    if (lastErr) break;
  }

  if (lastErr || !sentAny) {
    let code = "network";
    if (lastErr?.body === "empty_stream") {
      code = "empty_response";
    } else if (lastErr && typeof lastErr === "object" && lastErr.status) {
      if (lastErr.status === 401 || lastErr.status === 403) code = "auth";
      else if (lastErr.status === 200) code = "response_error";
      else code = String(lastErr.status);
    } else {
      const m = (lastErr?.message || lastErr?.name || String(lastErr || "")).toLowerCase();
      if (m.includes("abort") || m.includes("timeout")) code = "timeout";
    }
    console.error("[OpenRouter] all models failed", {
      code,
      status: lastErr?.status || null,
      body: sanitizeMonitorText(lastErr?.body || lastErr?.message || "", 500),
      models: requestModels
    });
    aiDiagnostic(req, "openrouter_failed", {
      code,
      statusCode: lastErr?.status || null,
      detail: sanitizeMonitorText(lastErr?.body || lastErr?.message || "", 500),
    });
    res.write(`event: error\ndata: ${JSON.stringify({
      error: code,
      statusCode: lastErr?.status || null,
      detail: sanitizeMonitorText(lastErr?.body || lastErr?.message || "", 500),
      requestId: req.aiRequestId || null,
    })}\n\n`);
    res.end();
  }
});

// Vision endpoint — تحليل الصور والملفات بموديلات Vision قوية
app.post("/api/openrouter/vision", async (req, res) => {
  const { imageBase64, prompt, maxTokens } = req.body || {};
  const images = Array.isArray(imageBase64) ? imageBase64 : [imageBase64];
  const imageChars = images.reduce((total, image) => total + (typeof image === "string" ? image.length : 0), 0);
  aiDiagnostic(req, "payload_received", {
    promptChars: typeof prompt === "string" ? prompt.length : 0,
    imageCount: images.length,
    imageChars,
    maxTokens: Number(maxTokens) || null,
    hasOpenRouterKey: Boolean(OPENROUTER_KEY),
  });
  if (!OPENROUTER_KEY) {
    console.error("[OpenRouter Vision] OPENROUTER_API_KEY is not configured");
    res.status(503).json({ ok: false, error: "openrouter_key_not_configured" });
    return;
  }
  if (!images.length || images.length > 12 || images.some((image) => typeof image !== "string" || !image) || !prompt) {
    res.status(400).json({ ok: false, error: "missing_params" });
    return;
  }
  if (
    String(prompt).length > AI_MAX_PROMPT_CHARS ||
    imageChars > AI_MAX_IMAGE_CHARS
  ) {
    res.status(413).json({
      ok: false,
      error: "payload_too_large",
      detail: `prompt_chars=${String(prompt).length}/${AI_MAX_PROMPT_CHARS}; image_chars=${imageChars}/${AI_MAX_IMAGE_CHARS}`,
    });
    return;
  }
  const aiUser = await requireAiUser(req, res, maxTokens);
  if (!aiUser) return;
  const safeMaxTokens = Math.min(
    Math.max(Number(maxTokens) || 12000, 1000),
    AI_MAX_TOKENS_PER_REQUEST
  );
  console.log("[AI] vision request", {
    user: aiUser.email,
    promptChars: String(prompt).length,
    imageCount: images.length,
    imageChars,
    maxTokens: safeMaxTokens
  });
  // تحليل الصورة لا ينتقل تلقائياً إلى نماذج أخرى؛ هذا الاستدعاء هو المحاولة الوحيدة.
  const VISION_MODELS = [
    safeOpenRouterModel(process.env.AI_VISION_MODEL, "google/gemini-4-hydrogen")
  ];
  let lastErr = null;
  for (const model of VISION_MODELS) {
    const ctrl = new AbortController();
    const tm = setTimeout(() => ctrl.abort(), 60000);
    try {
      aiDiagnostic(req, "openrouter_dispatch", { model, imageCount: images.length, imageChars });
      const upstream = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Authorization": `Bearer ${OPENROUTER_KEY}`,
          "HTTP-Referer": process.env.FRONTEND_URL || "https://aplus.blog",
          "X-Title": "A+ Medical Vision"
        },
        body: JSON.stringify({
          model,
          messages: [
            {
              role: "system",
              content: `${AI_QUALITY_SYSTEM}
حلل الصورة بدقة. لا تخمن النصوص أو الأرقام غير الواضحة،
واذكر بوضوح أي جزء لم تستطع قراءته.`
            },
            {
              role: "user",
              content: [
                { type: "text", text: prompt },
                ...images.map((image) => ({ type: "image_url", image_url: { url: image } })),
              ]
            }
          ],
          max_completion_tokens: safeMaxTokens,
          temperature: 0.1,
          top_p: 0.9
        }),
        signal: ctrl.signal
      });
      aiDiagnostic(req, "openrouter_response", { model, statusCode: upstream.status });
      const data = await upstream.json().catch(() => null);
      const apiError = openRouterPayloadError(data);
      if (!upstream.ok || apiError) {
        lastErr = {
          status: apiError?.code || upstream.status,
          body: apiError?.message || sanitizeMonitorText(`HTTP ${upstream.status}`, 500),
        };
        // لا توجد محاولة ثانية بعد أي استجابة أو خطأ.
      } else {
        const content = openRouterTextContent(data?.choices?.[0]?.message?.content);
        if (content) {
          res.json({ ok: true, content, model });
          return;
        }
        lastErr = { status: 502, body: "empty_response" };
      }
    } catch (e) {
      lastErr = {
        status: e?.name === "AbortError" ? 504 : 503,
        body: sanitizeMonitorText(e?.name === "AbortError" ? "timeout" : (e?.message || "network"), 500),
      };
    } finally {
      clearTimeout(tm);
    }
  }
  let code = "network";
  if (lastErr && typeof lastErr === "object" && lastErr.status) {
    if (lastErr.status === 401 || lastErr.status === 403) code = "auth";
    else code = String(lastErr.status);
  }
  aiDiagnostic(req, "openrouter_failed", {
    code,
    statusCode: lastErr?.status || null,
    detail: sanitizeMonitorText(lastErr?.body || "", 500),
  });
  res.status(lastErr?.status === 413 ? 413 : 502).json({
    ok: false,
    error: code,
    upstreamStatus: lastErr?.status || null,
    detail: sanitizeMonitorText(lastErr?.body || "", 500),
  });
});

// ══════════════════════════════════════════════
// Community discussion — authenticated posting, plain text, reporting and blocking
// ══════════════════════════════════════════════
const COMMUNITY_CHANNELS = new Set([
  "general", "medicine", "nursing", "pharmacy", "dentistry",
  "laboratory", "allied_health", "public_health", "study_support",
  "allied-health", "other"
]);
const COMMUNITY_CONTENT_TYPES = new Set([
  "message", "discussion", "question", "summary", "study_question"
]);
const communityPostWindows = new Map();

function communityChannel(value) {
  const channel = String(value || "general").trim().toLowerCase();
  return COMMUNITY_CHANNELS.has(channel) ? channel : null;
}

function communityUserName(user) {
  return String(user?.full_name || user?.fullName || user?.email?.split("@")[0] || "عضو")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 60) || "عضو";
}

async function requireCommunityUser(req, res) {
  const auth = String(req.headers.authorization || "");
  const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const token = req.headers["x-session-token"] || bearer;
  const user = await getSessionUser(token);
  if (!user) {
    res.status(401).json({ ok: false, error: "login_required", msg: "سجل الدخول للمشاركة" });
    return null;
  }
  if (user.banned) {
    res.status(403).json({ ok: false, error: "account_blocked", msg: "الحساب موقوف" });
    return null;
  }
  const communityBlock = await db.query(
    "SELECT 1 FROM community_blocks WHERE owner_email='__admin__' AND blocked_email=$1 LIMIT 1",
    [user.email]
  );
  if (communityBlock.rowCount) {
    res.status(403).json({ ok: false, error: "community_access_blocked", msg: "تم إيقاف المشاركة في المجتمع" });
    return null;
  }
  return user;
}

function communityRateAllowed(email) {
  const now = Date.now();
  const key = String(email || "");
  const record = communityPostWindows.get(key);
  if (!record || now - record.startedAt >= 60_000) {
    communityPostWindows.set(key, { startedAt: now, count: 1 });
    return true;
  }
  if (record.count >= 12) return false;
  record.count += 1;
  return true;
}

function publicCommunityMessage(row, mine = false) {
  return {
    id: row.id,
    authorName: row.author_name,
    channel: row.channel,
    content: row.content,
    contentType: row.content_type,
    replyTo: row.reply_to || null,
    createdAt: Number(row.created_at) || 0,
    mine: !!mine
  };
}

app.get("/api/community/membership", async (req, res) => {
  try {
    if (!dbReady) return res.status(503).json({ ok: false, error: "database_unavailable" });
    const auth = String(req.headers.authorization || "");
    const bearer = auth.startsWith("Bearer ") ? auth.slice(7) : "";
    const token = req.headers["x-session-token"] || bearer;
    let viewer = null;
    if (token) {
      viewer = await getSessionUser(token).catch(() => null);
      if (!viewer) return res.status(401).json({ ok: false, error: "login_required" });
    }
    const email = String(viewer?.email || "").trim().toLowerCase();
    const result = await db.query(
      `SELECT EXISTS(
         SELECT 1 FROM community_members WHERE email = $1
       ) AS joined,
       (SELECT COUNT(*)::int FROM community_members) AS member_count`,
      [email]
    );
    const row = result.rows[0] || {};
    res.json({
      ok: true,
      joined: !!row.joined,
      memberCount: Number(row.member_count) || 0
    });
  } catch (error) {
    console.error("community membership error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_unavailable" });
  }
});

app.post("/api/community/membership", async (req, res) => {
  try {
    if (!dbReady) return res.status(503).json({ ok: false, error: "database_unavailable" });
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const email = String(user.email || "").trim().toLowerCase();
    if (!email) return res.status(400).json({ ok: false, error: "account_email_required" });
    const joinedAt = Date.now();
    const inserted = await db.query(
      `INSERT INTO community_members (email, display_name, joined_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (email) DO NOTHING
       RETURNING joined_at`,
      [email, communityUserName(user), joinedAt]
    );
    const result = await db.query(
      `SELECT joined_at, (SELECT COUNT(*)::int FROM community_members) AS member_count
       FROM community_members WHERE email = $1`,
      [email]
    );
    const member = result.rows[0] || {};
    res.status(inserted.rows.length ? 201 : 200).json({
      ok: true,
      joined: true,
      alreadyJoined: !inserted.rows.length,
      joinedAt: Number(member.joined_at) || joinedAt,
      memberCount: Number(member.member_count) || 0
    });
  } catch (error) {
    console.error("community join error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_join_failed" });
  }
});

app.get("/api/community/messages", async (req, res) => {
  try {
    if (!dbReady) return res.status(503).json({ ok: false, error: "database_unavailable" });
    const channel = communityChannel(req.query.channel);
    if (!channel) return res.status(400).json({ ok: false, error: "invalid_channel" });
    const requestedLimit = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requestedLimit) ? Math.min(60, Math.max(1, requestedLimit)) : 40;
    const requestedBefore = Number(req.query.before);
    const before = Number.isFinite(requestedBefore) && requestedBefore > 0 ? requestedBefore : 0;
    const token = req.headers["x-session-token"];
    const viewer = token ? await getSessionUser(token).catch(() => null) : null;
    const result = await db.query(
      `SELECT m.id, m.author_email, m.author_name, m.channel, m.content,
              m.content_type, m.reply_to, m.created_at
       FROM community_messages m
       WHERE m.channel = $1 AND m.deleted_at = 0
         AND ($2::bigint = 0 OR m.created_at < $2)
         AND ($3::text IS NULL OR NOT EXISTS (
           SELECT 1 FROM community_blocks b
           WHERE b.owner_email = $3 AND b.blocked_email = m.author_email
         ))
       ORDER BY m.created_at DESC LIMIT $4`,
      [channel, before, viewer?.email || null, limit]
    );
    const messages = result.rows.reverse().map((row) =>
      publicCommunityMessage(row, viewer?.email === row.author_email)
    );
    res.json({ ok: true, messages });
  } catch (error) {
    console.error("community messages error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_unavailable" });
  }
});

app.post("/api/community/messages", async (req, res) => {
  try {
    if (!dbReady) return res.status(503).json({ ok: false, error: "database_unavailable" });
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const membership = await db.query(
      "SELECT 1 FROM community_members WHERE email=$1",
      [String(user.email || "").trim().toLowerCase()]
    );
    if (!membership.rows.length) {
      return res.status(403).json({
        ok: false,
        error: "community_join_required",
        msg: "انضم إلى المجتمع أولاً للمشاركة"
      });
    }
    const channel = communityChannel(req.body?.channel);
    const contentType = String(req.body?.contentType || "message");
    const content = String(req.body?.content || "").replace(/\u0000/g, "").trim();
    const replyTo = req.body?.replyTo ? String(req.body.replyTo).slice(0, 64) : null;
    if (!channel) return res.status(400).json({ ok: false, error: "invalid_channel" });
    if (!COMMUNITY_CONTENT_TYPES.has(contentType)) {
      return res.status(400).json({ ok: false, error: "invalid_content_type" });
    }
    if (!content || content.length > 4000) {
      return res.status(400).json({ ok: false, error: "content_length", msg: "الرسالة مطلوبة وبحد أقصى 4000 حرف" });
    }
    if (!communityRateAllowed(user.email)) {
      return res.status(429).json({ ok: false, error: "posting_rate_limit", msg: "أرسلت رسائل كثيرة؛ انتظر دقيقة ثم حاول مجدداً" });
    }
    let replyTargetEmail = "";
    if (replyTo) {
      const parent = await db.query(
        "SELECT id, author_email FROM community_messages WHERE id=$1 AND channel=$2 AND deleted_at=0",
        [replyTo, channel]
      );
      if (!parent.rows.length) return res.status(400).json({ ok: false, error: "reply_target_not_found" });
      replyTargetEmail = parent.rows[0].author_email;
    }
    const id = randomBytes(16).toString("hex");
    const createdAt = Date.now();
    const authorName = communityUserName(user);
    await db.query(
      `INSERT INTO community_messages
       (id, author_email, author_name, channel, content, content_type, reply_to, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [id, user.email, authorName, channel, content, contentType, replyTo, createdAt]
    );
    if (replyTargetEmail && replyTargetEmail !== user.email) {
      await db.query(
        "INSERT INTO notifications (id,user_email,message,type,created_at) VALUES ($1,$2,$3,$4,$5)",
        [randomBytes(12).toString("hex"), replyTargetEmail, `رد ${authorName} على مشاركتك في قناة ${channel}`, "community_reply", createdAt]
      ).catch((error) => console.warn("community reply notification failed:", error.message));
    }
    res.status(201).json({
      ok: true,
      message: publicCommunityMessage({
        id, author_name: authorName, channel, content,
        content_type: contentType, reply_to: replyTo, created_at: createdAt
      }, true)
    });
  } catch (error) {
    console.error("community post error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_post_failed" });
  }
});

app.delete("/api/community/messages/:id", async (req, res) => {
  try {
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const result = await db.query(
      `UPDATE community_messages SET deleted_at=$1
       WHERE id=$2 AND author_email=$3 AND deleted_at=0`,
      [Date.now(), String(req.params.id || "").slice(0, 64), user.email]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "message_not_found" });
    res.json({ ok: true });
  } catch (error) {
    console.error("community delete error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_delete_failed" });
  }
});

app.post("/api/community/reports", async (req, res) => {
  try {
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const messageId = String(req.body?.messageId || "").slice(0, 64);
    const reason = String(req.body?.reason || "").replace(/\u0000/g, "").trim().slice(0, 500);
    if (!messageId || !reason) return res.status(400).json({ ok: false, error: "report_details_required" });
    const target = await db.query(
      "SELECT author_email FROM community_messages WHERE id=$1 AND deleted_at=0",
      [messageId]
    );
    if (!target.rows.length) return res.status(404).json({ ok: false, error: "message_not_found" });
    if (target.rows[0].author_email === user.email) {
      return res.status(400).json({ ok: false, error: "cannot_report_own_message" });
    }
    const id = randomBytes(16).toString("hex");
    const result = await db.query(
      `INSERT INTO community_reports (id, message_id, reporter_email, reason, created_at)
       VALUES ($1,$2,$3,$4,$5) ON CONFLICT (message_id, reporter_email) DO NOTHING`,
      [id, messageId, user.email, reason, Date.now()]
    );
    if (!result.rowCount) return res.status(409).json({ ok: false, error: "already_reported" });
    res.status(201).json({ ok: true });
  } catch (error) {
    console.error("community report error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_report_failed" });
  }
});

app.post("/api/community/blocks", async (req, res) => {
  try {
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const messageId = String(req.body?.messageId || "").slice(0, 64);
    const target = await db.query(
      "SELECT author_email, author_name FROM community_messages WHERE id=$1 AND deleted_at=0",
      [messageId]
    );
    if (!target.rows.length) return res.status(404).json({ ok: false, error: "message_not_found" });
    if (target.rows[0].author_email === user.email) {
      return res.status(400).json({ ok: false, error: "cannot_block_self" });
    }
    const id = randomBytes(16).toString("hex");
    const result = await db.query(
      `INSERT INTO community_blocks (id, owner_email, blocked_email, display_name, created_at)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (owner_email, blocked_email) DO UPDATE SET display_name=EXCLUDED.display_name
       RETURNING id, display_name, created_at`,
      [id, user.email, target.rows[0].author_email, target.rows[0].author_name, Date.now()]
    );
    res.json({ ok: true, block: result.rows[0] });
  } catch (error) {
    console.error("community block error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_block_failed" });
  }
});

app.get("/api/community/blocks", async (req, res) => {
  try {
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const result = await db.query(
      "SELECT id, display_name, created_at FROM community_blocks WHERE owner_email=$1 ORDER BY created_at DESC",
      [user.email]
    );
    res.json({
      ok: true,
      blocks: result.rows.map((row) => ({
        id: row.id, displayName: row.display_name, createdAt: Number(row.created_at) || 0
      }))
    });
  } catch (error) {
    console.error("community block list error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_blocks_failed" });
  }
});

app.delete("/api/community/blocks/:id", async (req, res) => {
  try {
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const result = await db.query(
      "DELETE FROM community_blocks WHERE id=$1 AND owner_email=$2",
      [String(req.params.id || "").slice(0, 64), user.email]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "block_not_found" });
    res.json({ ok: true });
  } catch (error) {
    console.error("community unblock error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_unblock_failed" });
  }
});

// الرسائل الخاصة بين أعضاء المجتمع
app.get("/api/community/direct", async (req, res) => {
  try {
    if (!dbReady) return res.status(503).json({ ok: false, error: "database_unavailable" });
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const result = await db.query(
      `SELECT t.id, t.updated_at,
              CASE WHEN t.user_a=$1 THEN t.user_b ELSE t.user_a END AS partner_email,
              COALESCE(u.full_name, split_part(CASE WHEN t.user_a=$1 THEN t.user_b ELSE t.user_a END, '@', 1), 'عضو') AS partner_name,
              latest.content AS last_message, latest.created_at AS last_message_at
       FROM community_direct_threads t
       LEFT JOIN users u ON u.email = CASE WHEN t.user_a=$1 THEN t.user_b ELSE t.user_a END
       LEFT JOIN LATERAL (
         SELECT content, created_at FROM community_direct_messages
         WHERE thread_id=t.id AND deleted_at=0 ORDER BY created_at DESC LIMIT 1
       ) latest ON TRUE
       WHERE ((t.user_a=$1 AND t.hidden_a=FALSE) OR (t.user_b=$1 AND t.hidden_b=FALSE))
         AND NOT EXISTS (
           SELECT 1 FROM community_blocks b
           WHERE (b.owner_email=$1 AND b.blocked_email=CASE WHEN t.user_a=$1 THEN t.user_b ELSE t.user_a END)
              OR (b.owner_email=CASE WHEN t.user_a=$1 THEN t.user_b ELSE t.user_a END AND b.blocked_email=$1)
         )
       ORDER BY t.updated_at DESC LIMIT 50`,
      [user.email]
    );
    res.json({
      ok: true,
      conversations: result.rows.map((row) => ({
        id: row.id,
        partnerName: row.partner_name || "عضو",
        lastMessage: row.last_message || "",
        updatedAt: Number(row.last_message_at || row.updated_at) || 0
      }))
    });
  } catch (error) {
    console.error("community direct list error:", error?.message || error);
    res.status(500).json({ ok: false, error: "direct_list_failed" });
  }
});

app.post("/api/community/direct/start", async (req, res) => {
  try {
    if (!dbReady) return res.status(503).json({ ok: false, error: "database_unavailable" });
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const messageId = String(req.body?.messageId || "").slice(0, 64);
    const target = await db.query(
      "SELECT author_email FROM community_messages WHERE id=$1 AND deleted_at=0",
      [messageId]
    );
    if (!target.rows.length) return res.status(404).json({ ok: false, error: "message_not_found" });
    const partner = target.rows[0].author_email;
    if (!partner || partner === user.email) return res.status(400).json({ ok: false, error: "invalid_recipient" });
    const blocked = await db.query(
      `SELECT 1 FROM community_blocks
       WHERE (owner_email=$1 AND blocked_email=$2) OR (owner_email=$2 AND blocked_email=$1)
       LIMIT 1`,
      [user.email, partner]
    );
    if (blocked.rows.length) return res.status(403).json({ ok: false, error: "direct_blocked" });
    const userA = user.email < partner ? user.email : partner;
    const userB = user.email < partner ? partner : user.email;
    const id = randomBytes(16).toString("hex");
    const now = Date.now();
    const thread = await db.query(
      `INSERT INTO community_direct_threads (id,user_a,user_b,created_at,updated_at)
       VALUES ($1,$2,$3,$4,$4)
       ON CONFLICT (user_a,user_b) DO UPDATE SET updated_at=GREATEST(community_direct_threads.updated_at,EXCLUDED.updated_at)
       RETURNING id`,
      [id, userA, userB, now]
    );
    await db.query(
      "UPDATE community_direct_threads SET hidden_a=FALSE WHERE id=$1 AND user_a=$2",
      [thread.rows[0].id, user.email]
    );
    await db.query(
      "UPDATE community_direct_threads SET hidden_b=FALSE WHERE id=$1 AND user_b=$2",
      [thread.rows[0].id, user.email]
    );
    res.status(201).json({ ok: true, threadId: thread.rows[0].id });
  } catch (error) {
    console.error("community direct start error:", error?.message || error);
    res.status(500).json({ ok: false, error: "direct_start_failed" });
  }
});

app.get("/api/community/direct/:id/messages", async (req, res) => {
  try {
    if (!dbReady) return res.status(503).json({ ok: false, error: "database_unavailable" });
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const threadId = String(req.params.id || "").slice(0, 64);
    const thread = await db.query(
      `SELECT user_a,user_b FROM community_direct_threads
       WHERE id=$1 AND (user_a=$2 OR user_b=$2)`,
      [threadId, user.email]
    );
    if (!thread.rows.length) return res.status(404).json({ ok: false, error: "conversation_not_found" });
    const partner = thread.rows[0].user_a === user.email ? thread.rows[0].user_b : thread.rows[0].user_a;
    const blocked = await db.query(
      `SELECT 1 FROM community_blocks
       WHERE (owner_email=$1 AND blocked_email=$2) OR (owner_email=$2 AND blocked_email=$1)
       LIMIT 1`,
      [user.email, partner]
    );
    if (blocked.rows.length) return res.status(403).json({ ok: false, error: "direct_blocked" });
    const result = await db.query(
      `SELECT id,sender_email,content,created_at FROM community_direct_messages
       WHERE thread_id=$1 AND deleted_at=0 ORDER BY created_at DESC LIMIT 100`,
      [threadId]
    );
    res.json({
      ok: true,
      messages: result.rows.reverse().map((row) => ({
        id: row.id, mine: row.sender_email === user.email,
        content: row.content, createdAt: Number(row.created_at) || 0
      }))
    });
  } catch (error) {
    console.error("community direct messages error:", error?.message || error);
    res.status(500).json({ ok: false, error: "direct_messages_failed" });
  }
});

app.post("/api/community/direct/:id/messages", async (req, res) => {
  try {
    if (!dbReady) return res.status(503).json({ ok: false, error: "database_unavailable" });
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const threadId = String(req.params.id || "").slice(0, 64);
    const content = String(req.body?.content || "").replace(/\u0000/g, "").trim();
    if (!content || content.length > 4000) {
      return res.status(400).json({ ok: false, error: "content_length" });
    }
    if (!communityRateAllowed(user.email)) {
      return res.status(429).json({ ok: false, error: "posting_rate_limit", msg: "أرسلت رسائل كثيرة؛ انتظر دقيقة ثم حاول مجدداً" });
    }
    const thread = await db.query(
      `SELECT user_a,user_b FROM community_direct_threads
       WHERE id=$1 AND (user_a=$2 OR user_b=$2)`,
      [threadId, user.email]
    );
    if (!thread.rows.length) return res.status(404).json({ ok: false, error: "conversation_not_found" });
    const partner = thread.rows[0].user_a === user.email ? thread.rows[0].user_b : thread.rows[0].user_a;
    const blocked = await db.query(
      `SELECT 1 FROM community_blocks
       WHERE (owner_email=$1 AND blocked_email=$2) OR (owner_email=$2 AND blocked_email=$1)
       LIMIT 1`,
      [user.email, partner]
    );
    if (blocked.rows.length) return res.status(403).json({ ok: false, error: "direct_blocked" });
    const id = randomBytes(16).toString("hex");
    const createdAt = Date.now();
    await withDbTransaction(async (client) => {
      await client.query(
        "INSERT INTO community_direct_messages (id,thread_id,sender_email,content,created_at) VALUES ($1,$2,$3,$4,$5)",
        [id, threadId, user.email, content, createdAt]
      );
      await client.query(
        "UPDATE community_direct_threads SET updated_at=$1,hidden_a=FALSE,hidden_b=FALSE WHERE id=$2",
        [createdAt, threadId]
      );
    });
    await db.query(
      "INSERT INTO notifications (id,user_email,message,type,created_at) VALUES ($1,$2,$3,$4,$5)",
      [randomBytes(12).toString("hex"), partner, `رسالة خاصة جديدة من ${communityUserName(user)}`, "community_direct", createdAt]
    ).catch((error) => console.warn("community direct notification failed:", error.message));
    res.status(201).json({ ok: true, message: { id, mine: true, content, createdAt } });
  } catch (error) {
    console.error("community direct send error:", error?.message || error);
    res.status(500).json({ ok: false, error: "direct_send_failed" });
  }
});

app.delete("/api/community/direct/:id", async (req, res) => {
  try {
    if (!dbReady) return res.status(503).json({ ok: false, error: "database_unavailable" });
    const user = await requireCommunityUser(req, res);
    if (!user) return;
    const threadId = String(req.params.id || "").slice(0, 64);
    const result = await db.query(
      `UPDATE community_direct_threads
       SET hidden_a=CASE WHEN user_a=$2 THEN TRUE ELSE hidden_a END,
           hidden_b=CASE WHEN user_b=$2 THEN TRUE ELSE hidden_b END
       WHERE id=$1 AND (user_a=$2 OR user_b=$2) RETURNING id`,
      [threadId, user.email]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "conversation_not_found" });
    res.json({ ok: true });
  } catch (error) {
    console.error("community direct delete error:", error?.message || error);
    res.status(500).json({ ok: false, error: "direct_delete_failed" });
  }
});

app.get("/api/admin/community/reports", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "admin_required" });
    const result = await db.query(
      `SELECT r.id, r.message_id, r.reason, r.status, r.created_at,
              COALESCE(u.full_name, 'عضو') AS reporter_name,
              m.content, m.channel, m.author_name, m.deleted_at
       FROM community_reports r
       LEFT JOIN users u ON u.email=r.reporter_email
       LEFT JOIN community_messages m ON m.id=r.message_id
       WHERE r.status='open'
       ORDER BY r.created_at DESC LIMIT 200`
    );
    res.json({ ok: true, reports: result.rows });
  } catch (error) {
    console.error("community admin reports error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_reports_failed" });
  }
});

app.patch("/api/admin/community/reports/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "admin_required" });
    const status = String(req.body?.status || "");
    if (!["dismissed", "hidden"].includes(status)) {
      return res.status(400).json({ ok: false, error: "invalid_report_status" });
    }
    const result = await db.query(
      "UPDATE community_reports SET status=$1 WHERE id=$2 AND status='open' RETURNING message_id",
      [status, String(req.params.id || "").slice(0, 64)]
    );
    if (!result.rows.length) return res.status(404).json({ ok: false, error: "report_not_found" });
    if (status === "hidden") {
      await db.query(
        "UPDATE community_messages SET deleted_at=$1 WHERE id=$2 AND deleted_at=0",
        [Date.now(), result.rows[0].message_id]
      );
    }
    res.json({ ok: true });
  } catch (error) {
    console.error("community admin review error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_review_failed" });
  }
});

app.post("/api/admin/community/members", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "admin_required" });
    const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 254);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ ok: false, error: "valid_email_required" });
    }
    const account = await db.query(
      "SELECT email,full_name,banned,deleted_at FROM users WHERE lower(email)=lower($1) LIMIT 1",
      [email]
    );
    if (!account.rows.length || account.rows[0].deleted_at) {
      return res.status(404).json({ ok: false, error: "user_not_found" });
    }
    if (account.rows[0].banned) return res.status(409).json({ ok: false, error: "user_banned" });
    const now = Date.now();
    const member = await db.query(
      `INSERT INTO community_members (email,display_name,joined_at)
       VALUES ($1,$2,$3)
       ON CONFLICT (email) DO UPDATE SET display_name=EXCLUDED.display_name
       RETURNING email,display_name,joined_at`,
      [email, communityUserName(account.rows[0]), now]
    );
    res.status(201).json({ ok: true, member: member.rows[0] });
  } catch (error) {
    console.error("community admin add member error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_member_add_failed" });
  }
});

app.get("/api/admin/community/blocks", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "admin_required" });
    const result = await db.query(
      `SELECT b.id,b.blocked_email,b.display_name,b.reason,b.created_at
       FROM community_blocks b
       WHERE b.owner_email='__admin__'
       ORDER BY b.created_at DESC LIMIT 200`
    );
    res.json({ ok: true, blocks: result.rows });
  } catch (error) {
    console.error("community admin block list error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_admin_blocks_failed" });
  }
});

app.post("/api/admin/community/blocks", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "admin_required" });
    const email = String(req.body?.email || "").trim().toLowerCase().slice(0, 254);
    const reason = String(req.body?.reason || "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 500);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
      return res.status(400).json({ ok: false, error: "valid_email_required" });
    }
    const account = await db.query(
      "SELECT email,full_name,deleted_at FROM users WHERE lower(email)=lower($1) LIMIT 1",
      [email]
    );
    if (!account.rows.length || account.rows[0].deleted_at) {
      return res.status(404).json({ ok: false, error: "user_not_found" });
    }
    const result = await db.query(
      `INSERT INTO community_blocks (id,owner_email,blocked_email,display_name,reason,created_at)
       VALUES ($1,'__admin__',$2,$3,$4,$5)
       ON CONFLICT (owner_email,blocked_email) DO UPDATE
         SET display_name=EXCLUDED.display_name,reason=EXCLUDED.reason
       RETURNING id,blocked_email,display_name,reason,created_at`,
      [randomBytes(16).toString("hex"), account.rows[0].email, communityUserName(account.rows[0]), reason, Date.now()]
    );
    await db.query("DELETE FROM community_members WHERE email=$1", [account.rows[0].email]);
    res.status(201).json({ ok: true, block: result.rows[0] });
  } catch (error) {
    console.error("community admin block user error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_admin_block_failed" });
  }
});

app.delete("/api/admin/community/blocks/:email", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "admin_required" });
    const email = decodeURIComponent(String(req.params.email || "")).trim().toLowerCase().slice(0, 254);
    const result = await db.query(
      "DELETE FROM community_blocks WHERE owner_email='__admin__' AND blocked_email=$1 RETURNING id",
      [email]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "community_block_not_found" });
    res.json({ ok: true });
  } catch (error) {
    console.error("community admin unblock user error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_admin_unblock_failed" });
  }
});

app.delete("/api/admin/community/members/:email", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "admin_required" });
    const email = decodeURIComponent(String(req.params.email || "")).trim().toLowerCase().slice(0, 254);
    const result = await db.query("DELETE FROM community_members WHERE email=$1 RETURNING email", [email]);
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "community_member_not_found" });
    res.json({ ok: true });
  } catch (error) {
    console.error("community admin remove member error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_member_remove_failed" });
  }
});

app.delete("/api/admin/community/messages/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "admin_required" });
    const result = await db.query(
      "UPDATE community_messages SET deleted_at=$1 WHERE id=$2 AND deleted_at=0 RETURNING id",
      [Date.now(), String(req.params.id || "").slice(0, 64)]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "message_not_found" });
    res.json({ ok: true });
  } catch (error) {
    console.error("community admin delete message error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_admin_delete_failed" });
  }
});

app.delete("/api/admin/community/direct/messages/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "admin_required" });
    const result = await db.query(
      "UPDATE community_direct_messages SET deleted_at=$1 WHERE id=$2 AND deleted_at=0 RETURNING id",
      [Date.now(), String(req.params.id || "").slice(0, 64)]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "direct_message_not_found" });
    res.json({ ok: true });
  } catch (error) {
    console.error("community admin delete direct message error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_direct_admin_delete_failed" });
  }
});

app.get("/api/admin/community/direct", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "admin_required" });
    const requested = Number.parseInt(req.query.limit, 10);
    const limit = Number.isFinite(requested) ? Math.min(100, Math.max(1, requested)) : 50;
    const result = await db.query(
      `SELECT t.id,t.user_a,t.user_b,t.updated_at,
              COALESCE(ua.full_name,t.user_a) AS name_a,
              COALESCE(ub.full_name,t.user_b) AS name_b,
              COUNT(m.id) FILTER (WHERE m.deleted_at=0)::int AS message_count,
              MAX(m.created_at) FILTER (WHERE m.deleted_at=0) AS last_message_at
       FROM community_direct_threads t
       LEFT JOIN users ua ON ua.email=t.user_a
       LEFT JOIN users ub ON ub.email=t.user_b
       LEFT JOIN community_direct_messages m ON m.thread_id=t.id
       GROUP BY t.id,ua.full_name,ub.full_name
       ORDER BY COALESCE(MAX(m.created_at) FILTER (WHERE m.deleted_at=0),t.updated_at) DESC
       LIMIT $1`,
      [limit]
    );
    res.json({ ok: true, conversations: result.rows });
  } catch (error) {
    console.error("community admin direct list error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_admin_direct_list_failed" });
  }
});

app.delete("/api/admin/community/direct/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "admin_required" });
    const result = await db.query(
      "DELETE FROM community_direct_threads WHERE id=$1 RETURNING id",
      [String(req.params.id || "").slice(0, 64)]
    );
    if (!result.rowCount) return res.status(404).json({ ok: false, error: "conversation_not_found" });
    res.json({ ok: true });
  } catch (error) {
    console.error("community admin delete conversation error:", error?.message || error);
    res.status(500).json({ ok: false, error: "community_direct_admin_delete_failed" });
  }
});

// Static files — يخدم من public/ داخل standalone أو من ../public
app.get(["/", "/index.html"], async (req, res, next) => {
  try {
    let html = "";
    let lastError;
    for (const indexPath of [
      path.join(__dirname, "public", "index.html"),
      path.join(__dirname, "..", "public", "index.html"),
    ]) {
      try {
        html = await fs.readFile(indexPath, "utf8");
        break;
      } catch (error) {
        lastError = error;
        if (error?.code !== "ENOENT") throw error;
      }
    }
    if (!html) return next(lastError || new Error("frontend_index_not_found"));
    html = html
      .replace(/<script\b[^>]*src=["']\/tap-payment-(?:methods|inline)\.js["'][^>]*>\s*<\/script>/gi, "")
      .replace(/https:\/\/tap-sdks\.b-cdn\.net/g, "");
    res.set("Cache-Control", "no-cache").type("html").send(html);
  } catch (error) {
    next(error);
  }
});
app.use(express.static(path.join(__dirname, "public"), { etag: true, lastModified: true }));
app.use(express.static(path.join(__dirname, "..", "public"), { etag: true, lastModified: true }));

// ══════════════════════════════════════════════
// Fatora hosted checkout
// Required server secret: FATORA_API_KEY
// Optional: FATORA_CURRENCY=SAR, FATORA_MODE=live|test
// ══════════════════════════════════════════════
const FATORA_API_BASE = "https://api.fatora.io/v1";
const FATORA_CURRENCY = /^[A-Z]{3}$/.test(String(process.env.FATORA_CURRENCY || "SAR").trim().toUpperCase())
  ? String(process.env.FATORA_CURRENCY || "SAR").trim().toUpperCase()
  : "SAR";

function fatoraFrontendUrl(query) {
  const base = String(process.env.FRONTEND_URL || "https://aplus.blog").replace(/\/+$/, "");
  return `${base}/?${new URLSearchParams(query).toString()}`;
}

async function fatoraRequest(endpoint, payload) {
  const apiKey = String(process.env.FATORA_API_KEY || "").trim();
  if (!apiKey) throw new Error("FATORA_API_KEY is not configured");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  timeout.unref?.();
  try {
    const response = await fetch(`${FATORA_API_BASE}${endpoint}`, {
      method: "POST",
      headers: {
        "api_key": apiKey,
        "content-type": "application/json",
        "accept": "application/json",
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || String(data.status || "").toUpperCase() !== "SUCCESS") {
      const providerMessage = String(data?.error?.description || data?.description || "").slice(0, 180);
      const error = new Error(providerMessage || `Fatora request failed (${response.status})`);
      error.statusCode = response.status;
      throw error;
    }
    return data.result || {};
  } finally {
    clearTimeout(timeout);
  }
}

async function createFatoraCheckout({ orderId, amount, user, note, successQuery, failureQuery }) {
  const result = await fatoraRequest("/payments/checkout", {
    amount: Number(Number(amount).toFixed(2)),
    currency: FATORA_CURRENCY,
    order_id: String(orderId),
    client: {
      name: String(user?.full_name || user?.email || "A+ User").slice(0, 250),
      email: String(user?.email || "").trim().toLowerCase(),
    },
    language: "ar",
    success_url: fatoraFrontendUrl(successQuery),
    failure_url: fatoraFrontendUrl(failureQuery),
    note: String(note || "A+ Medical payment").slice(0, 250),
  });
  const checkoutUrl = String(result.checkout_url || "");
  let parsedUrl;
  try { parsedUrl = new URL(checkoutUrl); } catch {}
  if (!parsedUrl || parsedUrl.protocol !== "https:" || !parsedUrl.hostname) {
    throw new Error("Fatora returned an invalid checkout URL");
  }
  return { checkoutUrl, result };
}

async function verifyFatoraPayment(orderId, transactionId = "") {
  const payload = { order_id: String(orderId) };
  if (transactionId) payload.transaction_id = String(transactionId);
  const result = await fatoraRequest("/payments/verify", payload);
  return Array.isArray(result) ? result[0] || {} : result;
}

function fatoraPaymentIsValid(payment, expected) {
  if (!payment || String(payment.order_id || "") !== String(expected.orderId)) return false;
  if (String(payment.payment_status || "").toUpperCase() !== "SUCCESS") return false;
  const amount = Number(payment.amount);
  if (!Number.isFinite(amount) || Math.abs(amount - Number(expected.amount)) > 0.01) return false;
  if (String(payment.currency || "").toUpperCase() !== String(expected.currency).toUpperCase()) return false;
  const requiredMode = String(process.env.FATORA_MODE || "live").trim().toLowerCase();
  const returnedMode = String(payment.mode || "").trim().toLowerCase();
  if (returnedMode && requiredMode && returnedMode !== requiredMode) return false;
  return true;
}

app.post("/api/payment/fatora/create", async (req, res) => {
  return res.status(410).json({ ok: false, msg: "نظام الدفع عبر سلة فقط" });
  let orderId = "";
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user) return res.status(401).json({ ok: false, error: "login_required" });
    const setting = await db.query("SELECT value FROM settings WHERE key=$1 LIMIT 1", ["subscriptionPrice"]);
    const configuredAmount = Number(setting.rows[0]?.value);
    const amount = Number.isFinite(configuredAmount) && configuredAmount >= 1
      ? Number(configuredAmount.toFixed(2))
      : 29.99;
    orderId = `APLUS-${Date.now()}-${randomBytes(6).toString("hex")}`;
    await db.query(
      `INSERT INTO fatora_subscription_payments
       (order_id,user_email,amount,currency,status,created_at)
       VALUES ($1,$2,$3,$4,'pending',$5)`,
      [orderId, String(user.email).trim().toLowerCase(), amount, FATORA_CURRENCY, Date.now()]
    );
    const checkout = await createFatoraCheckout({
      orderId,
      amount,
      user,
      note: "A+ Medical monthly subscription",
      successQuery: { payment: "fatora", kind: "subscription" },
      failureQuery: { payment: "fatora", kind: "subscription", status: "failed" },
    });
    res.json({ ok: true, url: checkout.checkoutUrl, orderId, amount, currency: FATORA_CURRENCY });
  } catch (error) {
    if (orderId) {
      await db.query(
        "UPDATE fatora_subscription_payments SET status='failed' WHERE order_id=$1 AND status='pending'",
        [orderId]
      ).catch(() => {});
    }
    console.error("FATORA_SUBSCRIPTION_CREATE:", error?.message || error);
    res.status(502).json({ ok: false, error: "payment_invoice_failed" });
  }
});

app.post("/api/payment/fatora/confirm", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user) return res.status(401).json({ ok: false, error: "login_required" });
    const orderId = String(req.body?.orderId || req.body?.order_id || "").trim();
    const transactionId = String(req.body?.transactionId || req.body?.transaction_id || "").trim();
    if (!orderId) return res.status(400).json({ ok: false, error: "order_required" });
    const orderResult = await db.query(
      `SELECT * FROM fatora_subscription_payments
       WHERE order_id=$1 AND user_email=$2 LIMIT 1`,
      [orderId, String(user.email).trim().toLowerCase()]
    );
    if (!orderResult.rows.length) return res.status(404).json({ ok: false, error: "payment_not_found" });
    const order = orderResult.rows[0];
    if (order.status === "paid") {
      const current = await db.query("SELECT premium_expiry FROM users WHERE email=$1", [user.email]);
      return res.json({ ok: true, paid: true, premiumExpiry: Number(current.rows[0]?.premium_expiry) || 0 });
    }
    const payment = await verifyFatoraPayment(orderId, transactionId);
    if (!fatoraPaymentIsValid(payment, {
      orderId,
      amount: Number(order.amount),
      currency: order.currency,
    })) {
      return res.status(400).json({ ok: false, error: "payment_not_verified" });
    }
    const now = Date.now();
    const result = await withDbTransaction(async (client) => {
      const lockedOrder = await client.query(
        "SELECT * FROM fatora_subscription_payments WHERE order_id=$1 FOR UPDATE",
        [orderId]
      );
      if (!lockedOrder.rows.length) throw new Error("payment_not_found");
      if (lockedOrder.rows[0].status === "paid") {
        const existingUser = await client.query("SELECT premium_expiry FROM users WHERE email=$1", [user.email]);
        return { alreadyPaid: true, premiumExpiry: Number(existingUser.rows[0]?.premium_expiry) || 0 };
      }
      const lockedUser = await client.query("SELECT premium_expiry FROM users WHERE email=$1 FOR UPDATE", [user.email]);
      if (!lockedUser.rows.length) throw new Error("user_not_found");
      const expiry = Math.max(now, Number(lockedUser.rows[0].premium_expiry) || 0) + 30 * 24 * 60 * 60 * 1000;
      await client.query("UPDATE users SET premium_expiry=$1 WHERE email=$2", [expiry, user.email]);
      await client.query(
        `UPDATE fatora_subscription_payments
         SET status='paid',provider_transaction_id=$1,paid_at=$2
         WHERE order_id=$3 AND status='pending'`,
        [String(payment.transaction_id || transactionId).slice(0, 160), now, orderId]
      );
      return { alreadyPaid: false, premiumExpiry: expiry };
    });
    invalidateSessionCache(user.email);
    if (!result.alreadyPaid) {
      broadcastEvent({ type: "subscription_updated", email: user.email, premiumExpiry: result.premiumExpiry });
    }
    res.json({ ok: true, paid: true, premiumExpiry: result.premiumExpiry });
  } catch (error) {
    console.error("FATORA_SUBSCRIPTION_CONFIRM:", error?.message || error);
    res.status(502).json({ ok: false, error: "payment_confirmation_failed" });
  }
});

// ══════════════════════════════════════════════
// Tap Payments — hosted checkout
// Required server secrets: TAP_SECRET_KEY, TAP_MERCHANT_ID
// Embedded card and Apple Pay also require TAP_PUBLIC_KEY from Tap.
// Optional: TAP_CURRENCY=SAR, FRONTEND_URL=https://your-site.example
// ══════════════════════════════════════════════
const TAP_API_BASE = "https://api.tap.company/v2";
const TAP_CURRENCY = /^[A-Z]{3}$/.test(
  String(process.env.TAP_CURRENCY || process.env.FATORA_CURRENCY || "SAR").trim().toUpperCase()
)
  ? String(process.env.TAP_CURRENCY || process.env.FATORA_CURRENCY || "SAR").trim().toUpperCase()
  : "SAR";
const TAP_PUBLIC_KEY = String(process.env.TAP_PUBLIC_KEY || "").trim();

function tapFrontendUrl(query) {
  const base = String(process.env.FRONTEND_URL || "https://aplus.blog").replace(/\/+$/, "");
  return `${base}/?${new URLSearchParams(query || {}).toString()}`;
}

async function tapRequest(endpoint, method = "POST", payload) {
  const secretKey = String(process.env.TAP_SECRET_KEY || "").trim();
  if (!secretKey) throw new Error("TAP_SECRET_KEY is not configured");
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 12_000);
  timeout.unref?.();
  try {
    const options = {
      method,
      headers: {
        authorization: `Bearer ${secretKey}`,
        "content-type": "application/json",
        accept: "application/json",
        lang_code: "ar",
      },
      signal: controller.signal,
    };
    if (payload !== undefined) options.body = JSON.stringify(payload);
    const response = await fetch(`${TAP_API_BASE}${endpoint}`, options);
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const providerMessage = String(
        data?.errors?.[0]?.description || data?.errors?.[0]?.message || data?.message || ""
      ).slice(0, 160);
      const error = new Error(providerMessage || `Tap request failed (${response.status})`);
      error.statusCode = response.status;
      throw error;
    }
    return data;
  } finally {
    clearTimeout(timeout);
  }
}

async function createTapCharge({ orderId, amount, user, phone, description, kind, tutorId, sourceId }) {
  const secretKey = String(process.env.TAP_SECRET_KEY || "").trim();
  const merchantId = String(process.env.TAP_MERCHANT_ID || "").trim();
  if (!secretKey) throw new Error("TAP_SECRET_KEY is not configured");
  if (!merchantId) throw new Error("TAP_MERCHANT_ID is not configured");
  const email = String(user?.email || "").trim().toLowerCase();
  if (!email) throw new Error("A customer email is required for Tap checkout");
  const phoneCountryCode = String(phone?.countryCode || phone?.country_code || "").replace(/\D/g, "").slice(0, 3);
  const phoneNumber = String(phone?.number || "").replace(/\D/g, "").replace(/^0+/, "").slice(0, 15);
  const tapSourceId = String(sourceId || "src_all").trim();
  const isTokenSource = /^tok_[A-Za-z0-9_-]{8,120}$/.test(tapSourceId);
  if (!isTokenSource && !["src_card", "src_apple_pay", "src_all"].includes(tapSourceId)) {
    throw new Error("Unsupported Tap payment source");
  }
  const fullName = String(user?.full_name || user?.name || email).trim().slice(0, 120);
  const nameParts = fullName.split(/\s+/).filter(Boolean);
  const firstName = String(nameParts.shift() || "A+").slice(0, 80);
  const lastName = String(nameParts.join(" ") || firstName).slice(0, 80);
  const amountValue = Number(Number(amount).toFixed(2));
  const returnQuery = { payment: "tap", kind: String(kind || "subscription"), order_id: String(orderId) };
  if (tutorId) returnQuery.tutor_id = String(tutorId);
  const customer = {
    first_name: firstName,
    last_name: lastName,
    email,
  };
  if (phoneCountryCode.length && phoneNumber.length >= 5) {
    customer.phone = {
      country_code: phoneCountryCode,
      number: phoneNumber,
    };
  } else if (!isTokenSource) {
    throw new Error("A valid customer phone number is required for Tap checkout");
  }
  const charge = await tapRequest("/charges/", "POST", {
    amount: amountValue,
    currency: TAP_CURRENCY,
    customer_initiated: true,
    threeDSecure: true,
    save_card: false,
    description: String(description || "A+ Medical payment").slice(0, 120),
    metadata: {
      udf1: String(orderId),
      udf2: email.slice(0, 100),
      udf3: String(kind || "subscription").slice(0, 40),
    },
    reference: {
      order: String(orderId),
      transaction: String(orderId),
    },
    customer,
    merchant: { id: merchantId },
    source: { id: tapSourceId },
    redirect: { url: tapFrontendUrl(returnQuery) },
  });
  const chargeId = String(charge?.id || "").trim();
  if (!chargeId) throw new Error("Tap did not return a charge ID");
  const checkoutUrl = String(charge?.transaction?.url || "");
  const status = String(charge?.status || "").toUpperCase();
  if (isTokenSource) {
    let redirectUrl = "";
    if (status !== "CAPTURED" && checkoutUrl) {
      let parsedRedirect;
      try { parsedRedirect = new URL(checkoutUrl); } catch {}
      if (!parsedRedirect || parsedRedirect.protocol !== "https:") {
        throw new Error("Tap returned an invalid 3DS redirect URL");
      }
      redirectUrl = parsedRedirect.href;
    }
    if (status !== "CAPTURED" && !redirectUrl) {
      throw new Error(`Tap charge requires follow-up (status: ${status || "unknown"})`);
    }
    return { checkoutUrl: "", redirectUrl, chargeId, charge, status };
  }
  let parsedUrl;
  try { parsedUrl = new URL(checkoutUrl); } catch {}
  if (
    !parsedUrl ||
    parsedUrl.protocol !== "https:" ||
    !(parsedUrl.hostname === "tap.company" || parsedUrl.hostname.endsWith(".tap.company"))
  ) {
    throw new Error("Tap returned an invalid checkout URL");
  }
  return { checkoutUrl, chargeId, charge, status };
}

async function getTapCharge(chargeId) {
  const safeChargeId = String(chargeId || "").trim();
  if (!/^chg_[A-Za-z0-9_-]{4,120}$/.test(safeChargeId)) throw new Error("Invalid Tap charge ID");
  return tapRequest(`/charges/${encodeURIComponent(safeChargeId)}`, "GET");
}

function tapChargeIsValid(payment, expected) {
  if (!payment || String(payment.id || "") !== String(expected.chargeId || "")) return false;
  if (String(payment.status || "").toUpperCase() !== "CAPTURED") return false;
  const amount = Number(payment.amount);
  if (!Number.isFinite(amount) || Math.abs(amount - Number(expected.amount)) > 0.01) return false;
  if (String(payment.currency || "").toUpperCase() !== String(expected.currency).toUpperCase()) return false;
  const providerOrder = String(
    payment?.reference?.order || payment?.order?.id || payment?.metadata?.udf1 || ""
  );
  if (providerOrder !== String(expected.orderId)) return false;
  const responseMerchantId = String(payment?.merchant?.id || payment?.merchant_id || "");
  const configuredMerchantId = String(process.env.TAP_MERCHANT_ID || "").trim();
  if (responseMerchantId && configuredMerchantId && responseMerchantId !== configuredMerchantId) return false;
  return true;
}

app.get("/api/payment/tap/inline-config", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user) return res.status(401).json({ ok: false, error: "login_required" });
    const merchantId = String(process.env.TAP_MERCHANT_ID || "").trim();
    if (!TAP_PUBLIC_KEY || !merchantId) {
      return res.status(503).json({ ok: false, error: "tap_inline_not_configured" });
    }
    const setting = await db.query("SELECT value FROM settings WHERE key=$1 LIMIT 1", ["subscriptionPrice"]);
    const configuredAmount = Number(setting.rows[0]?.value);
    const amount = Number.isFinite(configuredAmount) && configuredAmount >= 1
      ? Number(configuredAmount.toFixed(2))
      : 29.99;
    res.json({
      ok: true,
      publicKey: TAP_PUBLIC_KEY,
      merchantId,
      currency: TAP_CURRENCY,
      amount,
    });
  } catch (error) {
    console.error("TAP_INLINE_CONFIG:", error?.message || error);
    res.status(500).json({ ok: false, error: "tap_inline_config_failed" });
  }
});

app.post("/api/payment/tap/create", async (req, res) => {
  return res.status(410).json({ ok: false, msg: "نظام الدفع عبر سلة فقط" });
  let orderId = "";
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user) return res.status(401).json({ ok: false, error: "login_required" });
    const setting = await db.query("SELECT value FROM settings WHERE key=$1 LIMIT 1", ["subscriptionPrice"]);
    const configuredAmount = Number(setting.rows[0]?.value);
    const amount = Number.isFinite(configuredAmount) && configuredAmount >= 1
      ? Number(configuredAmount.toFixed(2))
      : 29.99;
    orderId = `APLUS-TAP-${Date.now()}-${randomBytes(6).toString("hex")}`;
    await db.query(
      `INSERT INTO tap_subscription_payments
       (order_id,user_email,amount,currency,status,created_at)
       VALUES ($1,$2,$3,$4,'pending',$5)`,
      [orderId, String(user.email).trim().toLowerCase(), amount, TAP_CURRENCY, Date.now()]
    );
    const checkout = await createTapCharge({
      orderId,
      amount,
      user,
      phone: req.body?.phone,
      sourceId: req.body?.sourceId,
      description: "A+ Medical monthly subscription",
      kind: "subscription",
    });
    await db.query(
      "UPDATE tap_subscription_payments SET tap_charge_id=$1 WHERE order_id=$2 AND status='pending'",
      [checkout.chargeId, orderId]
    );
    res.json({
      ok: true,
      url: checkout.checkoutUrl || "",
      redirectUrl: checkout.redirectUrl || "",
      tapId: checkout.chargeId,
      status: checkout.status || "",
      orderId,
      amount,
      currency: TAP_CURRENCY,
    });
  } catch (error) {
    if (orderId) {
      await db.query(
        "UPDATE tap_subscription_payments SET status='failed' WHERE order_id=$1 AND status='pending'",
        [orderId]
      ).catch(() => {});
    }
    console.error("TAP_SUBSCRIPTION_CREATE:", error?.message || error);
    res.status(502).json({ ok: false, error: "payment_invoice_failed" });
  }
});

app.post("/api/payment/tap/confirm", async (req, res) => {
  try {
    const user = await getSessionUser(req.headers["x-session-token"]);
    if (!user) return res.status(401).json({ ok: false, error: "login_required" });
    const orderId = String(req.body?.orderId || req.body?.order_id || "").trim();
    const tapId = String(req.body?.tapId || req.body?.tap_id || "").trim();
    if (!orderId || !tapId) return res.status(400).json({ ok: false, error: "order_and_tap_id_required" });
    const orderResult = await db.query(
      `SELECT * FROM tap_subscription_payments
       WHERE order_id=$1 AND user_email=$2 LIMIT 1`,
      [orderId, String(user.email).trim().toLowerCase()]
    );
    if (!orderResult.rows.length) return res.status(404).json({ ok: false, error: "payment_not_found" });
    const order = orderResult.rows[0];
    if (order.status === "paid") {
      const current = await db.query("SELECT premium_expiry FROM users WHERE email=$1", [user.email]);
      return res.json({ ok: true, paid: true, premiumExpiry: Number(current.rows[0]?.premium_expiry) || 0 });
    }
    if (!order.tap_charge_id || String(order.tap_charge_id) !== tapId) {
      return res.status(400).json({ ok: false, error: "tap_charge_mismatch" });
    }
    const payment = await getTapCharge(tapId);
    if (!tapChargeIsValid(payment, {
      chargeId: tapId,
      orderId,
      amount: Number(order.amount),
      currency: order.currency,
    })) {
      return res.status(400).json({ ok: false, error: "payment_not_verified" });
    }
    const now = Date.now();
    const result = await withDbTransaction(async (client) => {
      const lockedOrder = await client.query(
        "SELECT * FROM tap_subscription_payments WHERE order_id=$1 FOR UPDATE",
        [orderId]
      );
      if (!lockedOrder.rows.length) throw new Error("payment_not_found");
      if (lockedOrder.rows[0].status === "paid") {
        const existingUser = await client.query("SELECT premium_expiry FROM users WHERE email=$1", [user.email]);
        return { alreadyPaid: true, premiumExpiry: Number(existingUser.rows[0]?.premium_expiry) || 0 };
      }
      const lockedUser = await client.query("SELECT premium_expiry FROM users WHERE email=$1 FOR UPDATE", [user.email]);
      if (!lockedUser.rows.length) throw new Error("user_not_found");
      const expiry = Math.max(now, Number(lockedUser.rows[0].premium_expiry) || 0) + 30 * 24 * 60 * 60 * 1000;
      await client.query("UPDATE users SET premium_expiry=$1 WHERE email=$2", [expiry, user.email]);
      await client.query(
        `UPDATE tap_subscription_payments
         SET status='paid',tap_charge_id=$1,paid_at=$2
         WHERE order_id=$3 AND status='pending'`,
        [tapId, now, orderId]
      );
      return { alreadyPaid: false, premiumExpiry: expiry };
    });
    invalidateSessionCache(user.email);
    if (!result.alreadyPaid) {
      broadcastEvent({ type: "subscription_updated", email: user.email, premiumExpiry: result.premiumExpiry });
    }
    res.json({ ok: true, paid: true, premiumExpiry: result.premiumExpiry });
  } catch (error) {
    console.error("TAP_SUBSCRIPTION_CONFIRM:", error?.message || error);
    res.status(502).json({ ok: false, error: "payment_confirmation_failed" });
  }
});

// ══════════════════════════════════════════════
// 18. المعلم الخصوصي الحقيقي
// الدفع يتم عبر رابط سلة، ثم ينشئ المدير كود التفعيل
// ══════════════════════════════════════════════
function privateTutorId() {
  return randomBytes(12).toString("hex");
}
function privateTutorApplicationId() {
  return "PTA-" + randomBytes(12).toString("hex");
}

function privateTutorCode() {
  return "TUTOR-" + randomBytes(5).toString("hex").toUpperCase();
}

function privateTutorUser(req) {
  const token = req.headers["x-session-token"] || req.query.token;
  return token ? getSessionUser(token) : null;
}

function normalizePrivateTutorZoomUrl(value) {
  const raw = String(value == null ? "" : value).trim().slice(0, 1200);
  if (!raw) return "";
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase();
    if (url.protocol !== "https:" || !(host === "zoom.us" || host.endsWith(".zoom.us"))) return null;
    url.username = "";
    url.password = "";
    return url.toString();
  } catch {
    return null;
  }
}

function tutorEmailHtmlText(value) {
  return String(value == null ? "" : value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;"
  })[char]);
}

function formatPrivateTutor(row) {
  return {
    id: row.id,
    name: row.name,
    bio: row.bio || "",
    subject: row.subject || "",
    whatsapp: row.whatsapp || "",
    experience: row.experience || "",
    verificationStatus: row.verification_status || "approved",
    imageUrl: row.image_url || "",
    videoUrl: row.video_url || "",
    lessonPrice: Number(row.lesson_price) || 0,
    monthlyPrice: Number(row.monthly_price) || 0,
    dailySallaUrl: row.daily_salla_url || row.salla_url || "",
    monthlySallaUrl: row.monthly_salla_url || row.salla_url || "",
    packageSallaUrl: row.package_salla_url || "",
    packageLessons: Math.max(1, Number(row.package_lessons) || 10),
    sallaUrl: row.salla_url || "",
    isFree: !!row.free_access,
    tutorEmail: row.tutor_email || "",
    active: !!row.active,
    createdAt: Number(row.created_at) || 0
  };
}

async function notifyTutorByEmail(email, subject, title, message) {
  const html = `<!doctype html><html dir="rtl" lang="ar"><body style="font-family:Arial;background:#f6f7fb;padding:30px"><div style="max-width:560px;margin:auto;background:#fff;border-radius:16px;padding:28px;border:1px solid #e5e7eb"><h2 style="color:#4f46e5">${title}</h2><p style="line-height:2;color:#374151">${message}</p><p style="color:#6b7280;font-size:12px">منصة A+ — إشعار تلقائي</p></div></body></html>`;
  if (RESEND_KEY) {
    try { await _sendViaResend(email, subject, html); return true; } catch (e) { console.error("tutor email:", e.message); }
  }
  if (GMAIL_USER && GMAIL_PASS) {
    try {
      const transporter = nodemailer.createTransport({service:"gmail",auth:{user:GMAIL_USER,pass:GMAIL_PASS},connectionTimeout:8000});
      await transporter.sendMail({from:`"A+ الطبي" <${GMAIL_USER}>`,to:email,subject,html});
      return true;
    } catch (e) { console.error("tutor gmail:", e.message); }
  }
  console.log(`[TUTOR EMAIL DEV] ${email}: ${subject}`);
  return false;
}

app.post("/api/private-tutor-applications", async (req, res) => {
  try {
    const b = req.body || {}, name = String(b.fullName || "").trim().slice(0, 120);
    const email = String(b.email || "").trim().toLowerCase(), password = String(b.password || "");
    const whatsapp = String(b.whatsapp || "").trim().slice(0, 40), subject = String(b.subject || "").trim().slice(0, 120);
    const bio = String(b.bio || "").trim().slice(0, 3000), experience = String(b.experience || "").trim().slice(0, 2000);
    const certificate = String(b.certificateData || ""), certificateName = String(b.certificateName || "").slice(0, 180);
    if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) || password.length < 6 || !subject) {
      return res.status(400).json({ ok: false, msg: "الاسم والتخصص والإيميل وكلمة المرور (6 أحرف على الأقل) مطلوبة" });
    }
    const existingUser = await db.query("SELECT 1 FROM users WHERE lower(email)=lower($1) LIMIT 1", [email]);
    if (existingUser.rows.length) return res.status(409).json({ ok: false, msg: "الإيميل مستخدم مسبقاً. استخدم إيميلاً آخر." });
    const previous = await db.query("SELECT status FROM private_tutor_applications WHERE email=$1 AND status='pending' LIMIT 1", [email]);
    if (previous.rows.length) return res.status(409).json({ ok: false, msg: "لديك طلب قيد المراجعة مسبقاً" });
    const allowedCertificateTypes = ["application/pdf", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "image/gif", "image/bmp", "image/tiff"];
    const match = certificate ? certificate.match(/^data:([a-zA-Z0-9.+-]+);base64,(.+)$/) : null;
    if (certificate && (!match || !allowedCertificateTypes.includes(match[1].toLowerCase()) || Buffer.byteLength(match[2], "base64") > 16 * 1024 * 1024)) {
      return res.status(400).json({ ok: false, msg: "ارفع PDF أو Word أو صورة حتى 16MB" });
    }
    const certificateBuffer = match ? Buffer.from(match[2], "base64") : null;
    if (certificateBuffer && (!certificateBuffer.length || certificateBuffer.length > 16 * 1024 * 1024)) return res.status(400).json({ ok: false, msg: "الملف غير صالح أو يتجاوز 16MB" });
    const id = privateTutorApplicationId();
    await db.query(
      `INSERT INTO private_tutor_applications
       (id,full_name,email,password_hash,whatsapp,subject,bio,experience,certificate_path,certificate_name,certificate_mime,certificate_data,status,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'',$9,$10,$11,'pending',$12)`,
      [id, name, email, hashPassword(password), whatsapp, subject, bio, experience, certificateName || "", match?.[1] || "", certificateBuffer, Date.now()]
    );
    await db.query("INSERT INTO notifications (id,user_email,message,type,created_at) VALUES ($1,$2,$3,$4,$5)", [randomBytes(12).toString("hex"), email, "تم استلام طلب تسجيلك كمعلم خصوصي وسيتم مراجعته.", "tutor_application", Date.now()]).catch(() => {});
    const administrators = await db.query(
      "SELECT email FROM users WHERE is_admin=TRUE OR is_super_admin=TRUE OR is_moderator=TRUE UNION SELECT $1::text WHERE $1<>''",
      [String(process.env.ADMIN_EMAIL || "").trim().toLowerCase()]
    ).catch(() => ({ rows: [] }));
    await Promise.all(administrators.rows.map((admin) =>
      db.query(
        "INSERT INTO notifications (id,user_email,message,type,created_at) VALUES ($1,$2,$3,$4,$5)",
        [randomBytes(12).toString("hex"), String(admin.email || "").toLowerCase(), `طلب انضمام معلم جديد: ${name} (${email})`, "tutor_application_review", Date.now()]
      ).catch(() => {})
    ));
    await notifyTutorByEmail(email, "تم استلام طلب المعلم الخصوصي", "تم استلام طلبك", "تم إرسال طلبك بنجاح. سيقوم فريق الإدارة بمراجعته والرد عليك عبر البريد الإلكتروني.");
    res.status(201).json({ ok: true, msg: "تم إرسال طلبك، سيتم الرد عليك بعد المراجعة." });
  } catch (e) {
    console.error("tutor application:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر إرسال طلب التسجيل" });
  }
});

app.get("/api/private-tutor/me", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const t = await db.query("SELECT * FROM private_tutors WHERE lower(tutor_email)=lower($1) AND active=TRUE LIMIT 1", [user.email]);
    if (!t.rows.length) return res.status(403).json({ ok: false, msg: "لا توجد لوحة معلم مفعلة لهذا الحساب" });
    const tutor = t.rows[0], [bookings, rooms, recordings, views, profileChangeRequest] = await Promise.all([
      db.query(`SELECT b.*,u.full_name AS student_name FROM private_tutor_bookings b LEFT JOIN users u ON lower(u.email)=lower(b.student_email) WHERE b.tutor_id=$1 ORDER BY b.created_at DESC LIMIT 100`, [tutor.id]),
      db.query(`SELECT r.*,b.requested_date,b.requested_time FROM private_tutor_rooms r LEFT JOIN private_tutor_bookings b ON b.id=r.booking_id WHERE r.tutor_id=$1 AND r.status IN ('waiting','active') ORDER BY r.created_at DESC`, [tutor.id]),
      db.query(`SELECT rec.id,rec.room_id,rec.uploaded_by,rec.recording_url,rec.duration_sec,rec.mime_type,rec.file_size,rec.created_at,r.student_email FROM private_tutor_recordings rec JOIN private_tutor_rooms r ON r.id=rec.room_id WHERE r.tutor_id=$1 ORDER BY rec.created_at DESC LIMIT 100`, [tutor.id]),
      db.query("SELECT COUNT(*)::int AS count FROM private_tutor_profile_views WHERE tutor_id=$1", [tutor.id]),
      db.query("SELECT id,requested_data,status,review_note,created_at,reviewed_at FROM private_tutor_profile_change_requests WHERE tutor_id=$1 ORDER BY created_at DESC LIMIT 1", [tutor.id])
    ]);
    res.json({ ok: true, tutor: { ...formatPrivateTutor(tutor), zoomUrl: tutor.zoom_url || "" }, stats: { views: Number(views.rows[0]?.count) || 0, bookings: bookings.rows.length, pendingBookings: bookings.rows.filter((b) => b.status === "pending" || b.status === "proposed").length, confirmedBookings: bookings.rows.filter((b) => b.status === "confirmed").length, live: rooms.rows.length, recordings: recordings.rows.length }, bookings: bookings.rows, currentLectures: rooms.rows, recordings: recordings.rows, profileChangeRequest: profileChangeRequest.rows[0] || null });
  } catch (e) { res.status(500).json({ ok: false, msg: "تعذر تحميل لوحة المعلم" }); }
});

app.patch("/api/private-tutor/zoom-link", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const zoomUrl = normalizePrivateTutorZoomUrl(req.body?.zoomUrl);
    if (zoomUrl === null) return res.status(400).json({ ok: false, msg: "أدخل رابط Zoom آمنًا يبدأ بـ https:// ومن نطاق zoom.us" });
    const result = await db.query(
      "UPDATE private_tutors SET zoom_url=$1 WHERE lower(tutor_email)=lower($2) AND active=TRUE RETURNING id",
      [zoomUrl, String(user.email || "").toLowerCase()]
    );
    if (!result.rows.length) return res.status(403).json({ ok: false, msg: "هذه الصفحة للمعلم فقط" });
    res.json({ ok: true, zoomUrl });
  } catch (e) {
    console.error("private tutor zoom link:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر حفظ رابط Zoom" });
  }
});

app.post("/api/private-tutor/profile-change-requests", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const tutorResult = await db.query(
      "SELECT id,tutor_email FROM private_tutors WHERE lower(tutor_email)=lower($1) AND active=TRUE LIMIT 1",
      [user.email]
    );
    if (!tutorResult.rows.length) return res.status(403).json({ ok: false, msg: "هذه الخدمة للمعلم فقط" });
    const body = req.body && typeof req.body === "object" ? req.body : {};
    const clean = (value, max) => String(value == null ? "" : value).trim().slice(0, max);
    const requestedData = {
      name: clean(body.name, 120),
      subject: clean(body.subject, 120),
      whatsapp: clean(body.whatsapp, 40),
      bio: clean(body.bio, 2000),
      experience: clean(body.experience, 2000),
      imageUrl: clean(body.imageUrl, 1000),
      videoUrl: clean(body.videoUrl, 2000)
    };
    if (!requestedData.name || !requestedData.subject) {
      return res.status(400).json({ ok: false, msg: "الاسم والتخصص مطلوبان" });
    }
    for (const key of ["imageUrl", "videoUrl"]) {
      if (requestedData[key] && !/^https?:\/\/\S+$/i.test(requestedData[key])) {
        return res.status(400).json({ ok: false, msg: "روابط الصورة والفيديو يجب أن تبدأ بـ https:// أو http://" });
      }
    }
    const tutor = tutorResult.rows[0], now = Date.now();
    const inserted = await db.query(
      `INSERT INTO private_tutor_profile_change_requests
       (id,tutor_id,requested_data,status,created_at)
       VALUES ($1,$2,$3::jsonb,'pending',$4) RETURNING id,status,created_at`,
      ["PTCR-" + randomBytes(12).toString("hex"), tutor.id, JSON.stringify(requestedData), now]
    );
    const admins = await db.query(
      "SELECT email FROM users WHERE is_admin=TRUE OR is_super_admin=TRUE OR is_moderator=TRUE UNION SELECT $1::text WHERE $1<>''",
      [String(process.env.ADMIN_EMAIL || "").trim().toLowerCase()]
    ).catch(() => ({ rows: [] }));
    await Promise.all(admins.rows.map((admin) =>
      db.query(
        "INSERT INTO notifications (id,user_email,message,type,created_at) VALUES ($1,$2,$3,$4,$5)",
        [randomBytes(12).toString("hex"), String(admin.email || "").toLowerCase(), `طلب تعديل بيانات معلم: ${requestedData.name}`, "tutor_profile_change_review", now]
      ).catch(() => {})
    ));
    res.status(201).json({ ok: true, request: inserted.rows[0], msg: "تم إرسال طلب التعديل إلى الإدارة للمراجعة." });
  } catch (e) {
    if (e.code === "23505") return res.status(409).json({ ok: false, msg: "لديك طلب تعديل قيد المراجعة بالفعل" });
    console.error("private tutor profile change request:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر إرسال طلب تعديل البيانات" });
  }
});

app.get("/api/admin/private-tutor-profile-change-requests", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    const q = await db.query(
      `SELECT r.id,r.tutor_id,r.requested_data,r.status,r.review_note,r.created_at,
              t.name AS current_name,t.tutor_email
       FROM private_tutor_profile_change_requests r
       JOIN private_tutors t ON t.id=r.tutor_id
       WHERE r.status='pending'
       ORDER BY r.created_at ASC LIMIT 200`
    );
    res.json({ ok: true, requests: q.rows });
  } catch (e) {
    console.error("private tutor profile change list:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر تحميل طلبات تعديل بيانات المعلمين" });
  }
});

app.patch("/api/admin/private-tutor-profile-change-requests/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    const id = String(req.params.id || "").slice(0, 100);
    const action = String(req.body?.action || "").toLowerCase();
    const note = String(req.body?.note || "").trim().slice(0, 1000);
    if (!["approve", "reject"].includes(action)) return res.status(400).json({ ok: false, msg: "الإجراء غير صالح" });
    const adminUser = await privateTutorUser(req);
    const reviewedBy = String(adminUser?.email || "").toLowerCase();
    const result = await withDbTransaction(async (client) => {
      const request = await client.query(
        `SELECT r.*,t.tutor_email FROM private_tutor_profile_change_requests r
         JOIN private_tutors t ON t.id=r.tutor_id
         WHERE r.id=$1 FOR UPDATE OF r`,
        [id]
      );
      if (!request.rows.length) {
        const error = new Error("طلب التعديل غير موجود"); error.statusCode = 404; throw error;
      }
      const row = request.rows[0];
      if (row.status !== "pending") {
        const error = new Error("تمت معالجة هذا الطلب مسبقاً"); error.statusCode = 409; throw error;
      }
      if (action === "approve") {
        const d = typeof row.requested_data === "string" ? JSON.parse(row.requested_data) : row.requested_data;
        await client.query(
          `UPDATE private_tutors SET name=$1,subject=$2,whatsapp=$3,bio=$4,experience=$5,image_url=$6,video_url=$7 WHERE id=$8`,
          [String(d.name || ""), String(d.subject || ""), String(d.whatsapp || ""), String(d.bio || ""),
            String(d.experience || ""), String(d.imageUrl || ""), String(d.videoUrl || ""), row.tutor_id]
        );
      }
      const updated = await client.query(
        `UPDATE private_tutor_profile_change_requests
         SET status=$1,review_note=$2,reviewed_by=$3,reviewed_at=$4
         WHERE id=$5 AND status='pending' RETURNING id,status`,
        [action === "approve" ? "approved" : "rejected", note, reviewedBy, Date.now(), id]
      );
      if (!updated.rows.length) {
        const error = new Error("تمت معالجة هذا الطلب في جلسة أخرى"); error.statusCode = 409; throw error;
      }
      return { request: updated.rows[0], tutorEmail: row.tutor_email };
    });
    const approved = action === "approve";
    const message = approved
      ? "وافقت الإدارة على طلب تعديل بيانات ملفك كمعلم."
      : `رفضت الإدارة طلب تعديل بيانات ملفك كمعلم.${note ? " الملاحظة: " + note : ""}`;
    await db.query(
      "INSERT INTO notifications (id,user_email,message,type,created_at) VALUES ($1,$2,$3,$4,$5)",
      [randomBytes(12).toString("hex"), String(result.tutorEmail || "").toLowerCase(), message, "tutor_profile_change", Date.now()]
    ).catch(() => {});
    res.json({ ok: true, status: result.request.status });
  } catch (e) {
    if (e.statusCode) return res.status(e.statusCode).json({ ok: false, msg: e.message });
    console.error("private tutor profile change review:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر معالجة طلب تعديل البيانات" });
  }
});

async function ensurePrivateTutorAccount(email, password, fullName) {
  const normalized = String(email || "").trim().toLowerCase();
  const secret = String(password || "");
  if (!normalized && !secret) return;
  if (!normalized || secret.length < 6) {
    const error = new Error("إيميل المعلم وكلمة المرور (6 أحرف على الأقل) مطلوبان معاً");
    error.code = "TUTOR_ACCOUNT_INVALID";
    throw error;
  }
  const existing = await db.query(
    "SELECT email,is_admin,is_super_admin FROM users WHERE email=$1 LIMIT 1",
    [normalized]
  );
  if (existing.rows[0]?.is_admin || existing.rows[0]?.is_super_admin) {
    const error = new Error("لا يمكن استخدام إيميل المدير كحساب معلم");
    error.code = "TUTOR_ACCOUNT_ADMIN";
    throw error;
  }
  const name = String(fullName || normalized.split("@")[0]).trim().slice(0, 120);
  if (existing.rows.length) {
    await db.query(
      `UPDATE users SET full_name=$1,password_hash=$2,email_verified=TRUE,
       deleted_at=NULL,banned=FALSE,login_attempts=0,locked_until=0,last_seen=$3
       WHERE email=$4`,
      [name, hashPassword(secret), Date.now(), normalized]
    );
  } else {
    await db.query(
      `INSERT INTO users
       (email,full_name,password_hash,email_verified,created_at,last_seen)
       VALUES ($1,$2,$3,TRUE,$4,$4)`,
      [normalized, name, hashPassword(secret), Date.now()]
    );
  }
  invalidateSessionCache(normalized);
}

async function tutorEntitlement(tutorId, email) {
  const normalizedEmail = String(email || "").toLowerCase();
  const now = Date.now();
  const tutor = await db.query("SELECT free_access FROM private_tutors WHERE id=$1 LIMIT 1", [tutorId]);
  if (tutor.rows[0]?.free_access) {
    return {
      lessonsRemaining: 999999,
      monthExpiresAt: 0,
      legacyActive: true,
      active: true
    };
  }
  const paid = await db.query(
    `SELECT
       COALESCE(SUM(CASE WHEN plan='lesson' AND lessons_remaining>0 THEN lessons_remaining ELSE 0 END),0) AS lessons_remaining,
       COALESCE(MAX(CASE WHEN plan='month' AND expires_at>$3 THEN expires_at ELSE 0 END),0) AS month_expires_at
     FROM private_tutor_payments
     WHERE tutor_id=$1 AND student_email=$2 AND status='paid'`,
    [tutorId, normalizedEmail, now]
  );
  const legacy = await db.query(
    `SELECT 1 FROM private_tutor_codes
     WHERE tutor_id=$1 AND student_email=$2 AND status='active'
     AND (plan='month' OR lessons_remaining>0 OR plan IS NULL)
     AND (expires_at IS NULL OR expires_at>$3) LIMIT 1`,
    [tutorId, normalizedEmail, now]
  );
  const lessonsRemaining = Number(paid.rows[0]?.lessons_remaining) || 0;
  const monthExpiresAt = Number(paid.rows[0]?.month_expires_at) || 0;
  return {
    lessonsRemaining,
    monthExpiresAt,
    legacyActive: legacy.rows.length > 0,
    active: legacy.rows.length > 0 || lessonsRemaining > 0 || monthExpiresAt > now
  };
}

async function tutorPaymentPlan(tutorId, email) {
  const ent = await tutorEntitlement(tutorId, email);
  return {
    ...ent,
    canBook: ent.active
  };
}

app.get("/api/private-tutors", async (_req, res) => {
  try {
    const result = await db.query(
      `SELECT t.*,
        (SELECT COALESCE(ROUND(AVG(r.rating)::numeric,1),0) FROM private_tutor_ratings r WHERE r.tutor_id=t.id) AS rating,
        (SELECT COUNT(*)::int FROM private_tutor_ratings r WHERE r.tutor_id=t.id) AS rating_count
       FROM private_tutors t
       WHERE t.active=TRUE AND COALESCE(t.verification_status,'approved')='approved'
       ORDER BY t.created_at DESC`
    );
    res.json({ ok: true, tutors: result.rows.map((row) => ({
      ...formatPrivateTutor(row),
      rating: Number(row.rating) || 0,
      ratingCount: Number(row.rating_count) || 0
    })) });
  } catch (e) {
    console.error("private tutors list:", e.message);
    res.status(500).json({ ok: false, tutors: [] });
  }
});

app.get("/api/private-tutors/:id/profile", async (req, res) => {
  try {
    const id = String(req.params.id || "");
    const tutorResult = await db.query(
      "SELECT * FROM private_tutors WHERE id=$1 AND active=TRUE AND COALESCE(verification_status,'approved')='approved' LIMIT 1",
      [id]
    );
    if (!tutorResult.rows.length) return res.status(404).json({ ok: false, msg: "المعلم غير موجود" });
    const user = await privateTutorUser(req);
    const email = user ? String(user.email || "").toLowerCase() : "";
    await db.query("INSERT INTO private_tutor_profile_views (id,tutor_id,viewer_email,created_at) VALUES ($1,$2,$3,$4)", [randomBytes(12).toString("hex"), id, email, Date.now()]).catch(() => {});
    const [likes, mine, ratings] = await Promise.all([
      db.query("SELECT COUNT(*)::int AS count FROM private_tutor_likes WHERE tutor_id=$1", [id]),
      email
        ? db.query("SELECT 1 FROM private_tutor_likes WHERE tutor_id=$1 AND student_email=$2 LIMIT 1", [id, email])
        : Promise.resolve({ rows: [] }),
      db.query("SELECT COALESCE(ROUND(AVG(rating)::numeric,1),0) AS average,COUNT(*)::int AS count FROM private_tutor_ratings WHERE tutor_id=$1", [id])
    ]);
    const tutor = formatPrivateTutor(tutorResult.rows[0]);
    res.json({
      ok: true,
      tutor,
      stats: {
        likes: Number(likes.rows[0]?.count) || 0,
        liked: mine.rows.length > 0,
        rating: Number(ratings.rows[0]?.average) || 0,
        ratingCount: Number(ratings.rows[0]?.count) || 0
      }
    });
  } catch (e) {
    console.error("private tutor profile:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر تحميل ملف المعلم" });
  }
});

app.post("/api/private-tutors/:id/like", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const tutorId = String(req.params.id || "");
    const email = String(user.email || "").toLowerCase();
    const existing = await db.query(
      "SELECT 1 FROM private_tutor_likes WHERE tutor_id=$1 AND student_email=$2 LIMIT 1",
      [tutorId, email]
    );
    if (existing.rows.length) {
      await db.query("DELETE FROM private_tutor_likes WHERE tutor_id=$1 AND student_email=$2", [tutorId, email]);
    } else {
      await db.query(
        "INSERT INTO private_tutor_likes (tutor_id,student_email,created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING",
        [tutorId, email, Date.now()]
      );
    }
    const total = await db.query("SELECT COUNT(*)::int AS count FROM private_tutor_likes WHERE tutor_id=$1", [tutorId]);
    res.json({ ok: true, liked: !existing.rows.length, likes: Number(total.rows[0]?.count) || 0 });
  } catch (e) {
    console.error("private tutor like:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر تسجيل الإعجاب" });
  }
});

app.post("/api/private-tutor-bookings/:bookingId/rating", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const rating = Number(req.body?.rating);
    const review = String(req.body?.review || "").trim().slice(0, 1000);
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
      return res.status(400).json({ ok: false, msg: "اختر تقييماً من نجمة إلى خمس نجوم" });
    }
    const booking = await db.query(
      `SELECT id,tutor_id,status FROM private_tutor_bookings
       WHERE id=$1 AND lower(student_email)=lower($2) LIMIT 1`,
      [String(req.params.bookingId || ""), String(user.email || "")]
    );
    if (!booking.rows.length) return res.status(404).json({ ok: false, msg: "الحجز غير موجود" });
    if (booking.rows[0].status !== "completed") {
      return res.status(409).json({ ok: false, msg: "يمكنك تقييم المعلم بعد انتهاء الدرس" });
    }
    await db.query(
      `INSERT INTO private_tutor_ratings
       (id,tutor_id,booking_id,student_email,rating,review,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (booking_id) DO UPDATE
       SET rating=EXCLUDED.rating,review=EXCLUDED.review,created_at=EXCLUDED.created_at`,
      [randomBytes(12).toString("hex"), booking.rows[0].tutor_id, booking.rows[0].id,
        String(user.email).toLowerCase(), rating, review, Date.now()]
    );
    const summary = await db.query(
      "SELECT COALESCE(ROUND(AVG(rating)::numeric,1),0) AS average,COUNT(*)::int AS count FROM private_tutor_ratings WHERE tutor_id=$1",
      [booking.rows[0].tutor_id]
    );
    res.json({
      ok: true,
      rating,
      review,
      average: Number(summary.rows[0]?.average) || 0,
      ratingCount: Number(summary.rows[0]?.count) || 0
    });
  } catch (e) {
    console.error("private tutor rating:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر حفظ التقييم" });
  }
});

app.get("/api/private-tutors/:id/payment-options", async (req, res) => {
  try {
    const result = await db.query(
      "SELECT * FROM private_tutors WHERE id=$1 AND active=TRUE LIMIT 1",
      [String(req.params.id || "")]
    );
    if (!result.rows.length) return res.status(404).json({ ok: false, msg: "المعلم غير موجود" });
    const tutor = result.rows[0];
    res.json({
      ok: true,
      tutor: formatPrivateTutor(tutor),
      options: {
        lesson: Number(tutor.lesson_price) || 0,
        month: Number(tutor.monthly_price) || 0
      }
    });
  } catch (e) {
    console.error("private tutor payment options:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر تحميل خيارات الدفع" });
  }
});

app.post("/api/private-tutors/:id/payment/create", async (req, res) => {
  return res.status(410).json({ ok: false, msg: "نظام الدفع عبر سلة فقط" });
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const tutorResult = await db.query(
      "SELECT * FROM private_tutors WHERE id=$1 AND active=TRUE LIMIT 1",
      [String(req.params.id || "")]
    );
    if (!tutorResult.rows.length) return res.status(404).json({ ok: false, msg: "المعلم غير موجود" });
    const tutor = tutorResult.rows[0];
    const plan = req.body?.plan === "month" ? "month" : req.body?.plan === "lesson" ? "lesson" : "";
    const amount = plan === "lesson" ? Number(tutor.lesson_price) : Number(tutor.monthly_price);
    if (!plan || !Number.isFinite(amount) || amount < 5) {
      return res.status(400).json({ ok: false, msg: "خيار الدفع غير متاح لهذا المعلم" });
    }
    const orderNumber = `TUTOR-${Date.now()}-${randomBytes(6).toString("hex")}`;
    const checkout = await createFatoraCheckout({
      orderId: orderNumber,
      amount,
      user,
      note: `A+ Medical - ${tutor.name} - ${plan === "month" ? "اشتراك شهر" : "شرح واحد"}`,
      successQuery: { payment: "fatora", kind: "tutor", tutor_id: tutor.id },
      failureQuery: { payment: "fatora", kind: "tutor", tutor_id: tutor.id, status: "failed" },
    });
    await db.query(
      `INSERT INTO private_tutor_payments
       (id,transaction_no,order_number,tutor_id,student_email,plan,amount,status,lessons_remaining,expires_at,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',0,0,$8)`,
      [privateTutorId(), orderNumber, orderNumber, tutor.id,
        String(user.email).toLowerCase(), plan, Number(amount.toFixed(2)), Date.now()]
    );
    res.json({
      ok: true,
      url: checkout.checkoutUrl,
      transactionNo: orderNumber,
      orderId: orderNumber,
      plan,
      amount: Number(amount.toFixed(2)),
      tutorName: tutor.name
    });
  } catch (e) {
    console.error("private tutor payment create:", e.message);
    res.status(502).json({ ok: false, msg: "تعذر إنشاء فاتورة الدفع" });
  }
});

app.post("/api/private-tutors/:id/payment/confirm", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const transactionNo = String(req.body?.transactionNo || req.body?.orderId || req.body?.order_id || "").trim();
    const transactionId = String(req.body?.transactionId || req.body?.transaction_id || "").trim();
    if (!transactionNo) return res.status(400).json({ ok: false, msg: "رقم العملية مطلوب" });
    const paymentResult = await db.query(
      `SELECT p.*, t.name AS tutor_name
       FROM private_tutor_payments p JOIN private_tutors t ON t.id=p.tutor_id
       WHERE p.transaction_no=$1 AND p.tutor_id=$2 AND p.student_email=$3 LIMIT 1`,
      [transactionNo, String(req.params.id || ""), String(user.email).toLowerCase()]
    );
    if (!paymentResult.rows.length) return res.status(404).json({ ok: false, msg: "عملية الدفع غير موجودة" });
    const payment = paymentResult.rows[0];
    if (payment.status === "paid") {
      const access = await tutorPaymentPlan(payment.tutor_id, user.email);
      return res.json({ ok: true, paid: true, access });
    }
    const invoice = await verifyFatoraPayment(transactionNo, transactionId);
    if (!fatoraPaymentIsValid(invoice, {
      orderId: transactionNo,
      amount: Number(payment.amount),
      currency: FATORA_CURRENCY,
    })) {
      return res.status(400).json({ ok: false, msg: "قيمة الفاتورة لا تطابق سعر الخدمة" });
    }
    const now = Date.now();
    await withDbTransaction(async (client) => {
      const locked = await client.query(
        "SELECT * FROM private_tutor_payments WHERE id=$1 FOR UPDATE",
        [payment.id]
      );
      if (!locked.rows.length || locked.rows[0].status === "paid") return;
      if (payment.plan === "month") {
        const current = await client.query(
          `SELECT COALESCE(MAX(expires_at),0) AS expires_at
           FROM private_tutor_payments
           WHERE tutor_id=$1 AND student_email=$2 AND plan='month' AND status='paid'`,
          [payment.tutor_id, String(user.email).toLowerCase()]
        );
        const expiresAt = Math.max(now, Number(current.rows[0]?.expires_at) || 0) + 30 * 86_400_000;
        await client.query(
          `UPDATE private_tutor_payments
           SET status='paid',lessons_remaining=0,expires_at=$1,paid_at=$2
           WHERE id=$3`,
          [expiresAt, now, payment.id]
        );
      } else {
        await client.query(
          `UPDATE private_tutor_payments
           SET status='paid',lessons_remaining=1,expires_at=$1,paid_at=$2
           WHERE id=$3`,
          [now + 90 * 86_400_000, now, payment.id]
        );
      }
    });
    const access = await tutorPaymentPlan(payment.tutor_id, user.email);
    broadcastEvent({ type: "private_tutor_payment", tutorId: payment.tutor_id, email: user.email });
    res.json({ ok: true, paid: true, access });
  } catch (e) {
    console.error("private tutor payment confirm:", e.message);
    res.status(502).json({ ok: false, msg: "تعذر تأكيد الدفع" });
  }
});

app.post("/api/private-tutors/:id/payment/tap/create", async (req, res) => {
  return res.status(410).json({ ok: false, msg: "نظام الدفع عبر سلة فقط" });
  let orderNumber = "";
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const tutorResult = await db.query(
      "SELECT * FROM private_tutors WHERE id=$1 AND active=TRUE LIMIT 1",
      [String(req.params.id || "")]
    );
    if (!tutorResult.rows.length) return res.status(404).json({ ok: false, msg: "المعلم غير موجود" });
    const tutor = tutorResult.rows[0];
    const plan = req.body?.plan === "month" ? "month" : req.body?.plan === "lesson" ? "lesson" : "";
    const amount = plan === "lesson" ? Number(tutor.lesson_price) : Number(tutor.monthly_price);
    if (!plan || !Number.isFinite(amount) || amount < 5) {
      return res.status(400).json({ ok: false, msg: "خيار الدفع غير متاح لهذا المعلم" });
    }
    orderNumber = `TUTOR-TAP-${Date.now()}-${randomBytes(6).toString("hex")}`;
    const paymentId = privateTutorId();
    await db.query(
      `INSERT INTO private_tutor_payments
       (id,transaction_no,order_number,tutor_id,student_email,plan,amount,status,lessons_remaining,expires_at,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',0,0,$8)`,
      [paymentId, orderNumber, orderNumber, tutor.id,
        String(user.email).toLowerCase(), plan, Number(amount.toFixed(2)), Date.now()]
    );
    const checkout = await createTapCharge({
      orderId: orderNumber,
      amount,
      user,
      phone: req.body?.phone,
      sourceId: req.body?.sourceId,
      description: `A+ Medical - ${tutor.name} - ${plan === "month" ? "اشتراك شهر" : "شرح واحد"}`,
      kind: "tutor",
      tutorId: tutor.id,
    });
    await db.query(
      "UPDATE private_tutor_payments SET tap_charge_id=$1 WHERE id=$2 AND status='pending'",
      [checkout.chargeId, paymentId]
    );
    res.json({
      ok: true,
      url: checkout.checkoutUrl,
      transactionNo: orderNumber,
      orderId: orderNumber,
      plan,
      amount: Number(amount.toFixed(2)),
      currency: TAP_CURRENCY,
      tutorName: tutor.name,
    });
  } catch (error) {
    if (orderNumber) {
      await db.query(
        "UPDATE private_tutor_payments SET status='failed' WHERE transaction_no=$1 AND status='pending'",
        [orderNumber]
      ).catch(() => {});
    }
    console.error("TAP_TUTOR_PAYMENT_CREATE:", error?.message || error);
    res.status(502).json({ ok: false, msg: "تعذر إنشاء فاتورة الدفع" });
  }
});

app.post("/api/private-tutors/:id/payment/tap/confirm", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const orderId = String(req.body?.orderId || req.body?.order_id || req.body?.transactionNo || "").trim();
    const tapId = String(req.body?.tapId || req.body?.tap_id || "").trim();
    if (!orderId || !tapId) return res.status(400).json({ ok: false, msg: "بيانات عملية الدفع غير مكتملة" });
    const paymentResult = await db.query(
      `SELECT p.*, t.name AS tutor_name
       FROM private_tutor_payments p JOIN private_tutors t ON t.id=p.tutor_id
       WHERE p.transaction_no=$1 AND p.tutor_id=$2 AND p.student_email=$3 LIMIT 1`,
      [orderId, String(req.params.id || ""), String(user.email).toLowerCase()]
    );
    if (!paymentResult.rows.length) return res.status(404).json({ ok: false, msg: "عملية الدفع غير موجودة" });
    const payment = paymentResult.rows[0];
    if (payment.status === "paid") {
      const access = await tutorPaymentPlan(payment.tutor_id, user.email);
      return res.json({ ok: true, paid: true, access });
    }
    if (!payment.tap_charge_id || String(payment.tap_charge_id) !== tapId) {
      return res.status(400).json({ ok: false, msg: "رقم عملية Tap لا يطابق الطلب" });
    }
    const charge = await getTapCharge(tapId);
    if (!tapChargeIsValid(charge, {
      chargeId: tapId,
      orderId,
      amount: Number(payment.amount),
      currency: TAP_CURRENCY,
    })) {
      return res.status(400).json({ ok: false, msg: "لم يتم تأكيد الدفع أو لا تطابق قيمة الفاتورة" });
    }
    const now = Date.now();
    await withDbTransaction(async (client) => {
      const locked = await client.query(
        "SELECT * FROM private_tutor_payments WHERE id=$1 FOR UPDATE",
        [payment.id]
      );
      if (!locked.rows.length || locked.rows[0].status === "paid") return;
      if (locked.rows[0].plan === "month") {
        const current = await client.query(
          `SELECT COALESCE(MAX(expires_at),0) AS expires_at
           FROM private_tutor_payments
           WHERE tutor_id=$1 AND student_email=$2 AND plan='month' AND status='paid'`,
          [payment.tutor_id, String(user.email).toLowerCase()]
        );
        const expiresAt = Math.max(now, Number(current.rows[0]?.expires_at) || 0) + 30 * 86_400_000;
        await client.query(
          `UPDATE private_tutor_payments
           SET status='paid',lessons_remaining=0,expires_at=$1,paid_at=$2
           WHERE id=$3`,
          [expiresAt, now, payment.id]
        );
      } else {
        await client.query(
          `UPDATE private_tutor_payments
           SET status='paid',lessons_remaining=1,expires_at=$1,paid_at=$2
           WHERE id=$3`,
          [now + 90 * 86_400_000, now, payment.id]
        );
      }
    });
    const access = await tutorPaymentPlan(payment.tutor_id, user.email);
    broadcastEvent({ type: "private_tutor_payment", tutorId: payment.tutor_id, email: user.email });
    res.json({ ok: true, paid: true, access });
  } catch (error) {
    console.error("TAP_TUTOR_PAYMENT_CONFIRM:", error?.message || error);
    res.status(502).json({ ok: false, msg: "تعذر تأكيد الدفع" });
  }
});

app.get("/api/private-tutors/:id/subscription", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.json({ ok: true, active: false, canBook: false, lessonsRemaining: 0, expiresAt: 0 });
    const access = await tutorPaymentPlan(String(req.params.id || ""), user.email);
    res.json({
      ok: true,
      active: access.active,
      canBook: access.canBook,
      lessonsRemaining: access.lessonsRemaining,
      expiresAt: access.monthExpiresAt
    });
  } catch {
    res.status(500).json({ ok: false, active: false, canBook: false, lessonsRemaining: 0, expiresAt: 0 });
  }
});

app.get("/api/admin/private-tutor-applications/:id/certificate", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).end();
    const q = await db.query("SELECT certificate_path,certificate_name,certificate_mime,certificate_data FROM private_tutor_applications WHERE id=$1", [String(req.params.id)]);
    if (!q.rows.length) return res.status(404).end();
    const application = q.rows[0];
    res.type(application.certificate_mime || "application/octet-stream");
    res.set("Cache-Control", "private, no-store");
    if (application.certificate_data) return res.send(application.certificate_data);
    if (!application.certificate_path) return res.status(404).end();
    res.sendFile(application.certificate_path);
  } catch { res.status(500).end(); }
});

app.get("/api/admin/private-tutor-applications", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    const q = await db.query("SELECT id,full_name,email,whatsapp,subject,bio,experience,certificate_name,certificate_mime,status,review_note,created_at,reviewed_at FROM private_tutor_applications ORDER BY created_at DESC LIMIT 200");
    res.json({ ok: true, applications: q.rows });
  } catch (e) { res.status(500).json({ ok: false, msg: "تعذر تحميل طلبات المعلمين" }); }
});

app.patch("/api/admin/private-tutor-applications/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    const id = String(req.params.id), action = String(req.body?.action || ""), note = String(req.body?.note || "").trim().slice(0, 1000);
    const q = await db.query("SELECT id,full_name,email,password_hash,whatsapp,subject,bio,experience,status FROM private_tutor_applications WHERE id=$1 LIMIT 1", [id]);
    if (!q.rows.length) return res.status(404).json({ ok: false, msg: "الطلب غير موجود" });
    const appRow = q.rows[0];
    if (appRow.status !== "pending") return res.status(400).json({ ok: false, msg: "تمت معالجة الطلب مسبقاً" });
    if (action === "reject") {
      const rejected = await db.query("UPDATE private_tutor_applications SET status='rejected',review_note=$1,reviewed_at=$2 WHERE id=$3 AND status='pending' RETURNING id", [note, Date.now(), id]);
      if (!rejected.rows.length) return res.status(409).json({ ok: false, msg: "تمت معالجة الطلب في جلسة أخرى" });
      await db.query("INSERT INTO notifications (id,user_email,message,type,created_at) VALUES ($1,$2,$3,$4,$5)", [randomBytes(12).toString("hex"), appRow.email, "تم تحديث طلب تسجيلك كمعلم خصوصي. راجع بريدك الإلكتروني.", "tutor_application", Date.now()]).catch(() => {});
      await notifyTutorByEmail(appRow.email, "تحديث طلب المعلم الخصوصي", "تحديث طلبك", `لم تتم الموافقة على الطلب حالياً.${note ? `<br>الملاحظة: ${note}` : ""}`);
      return res.json({ ok: true, status: "rejected" });
    }
    if (action !== "approve") return res.status(400).json({ ok: false, msg: "إجراء غير صالح" });
    const tutorId = privateTutorId(), now = Date.now();
    const tutor = await withDbTransaction(async (client) => {
      const locked = await client.query("SELECT status FROM private_tutor_applications WHERE id=$1 FOR UPDATE", [id]);
      if (!locked.rows.length || locked.rows[0].status !== "pending") {
        const error = new Error("تمت معالجة الطلب في جلسة أخرى");
        error.statusCode = locked.rows.length ? 409 : 404;
        throw error;
      }
      const existingUser = await client.query("SELECT email FROM users WHERE lower(email)=lower($1) FOR UPDATE", [appRow.email]);
      if (existingUser.rows.length) {
        const error = new Error("البريد الإلكتروني أصبح مستخدماً؛ راجع بيانات الطلب قبل الموافقة");
        error.statusCode = 409;
        throw error;
      }
      const inserted = await client.query(
        `INSERT INTO private_tutors
         (id,name,bio,subject,whatsapp,experience,verification_status,application_id,tutor_email,active,approved_at,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,'approved',$7,$8,TRUE,$9,$9) RETURNING *`,
        [tutorId, appRow.full_name, appRow.bio, appRow.subject, appRow.whatsapp, appRow.experience, id, appRow.email, now]
      );
      const account = await client.query(
        `INSERT INTO users (email,full_name,password_hash,email_verified,created_at,last_seen)
         VALUES ($1,$2,$3,TRUE,$4,$4) ON CONFLICT (email) DO NOTHING RETURNING email`,
        [appRow.email, appRow.full_name, appRow.password_hash, now]
      );
      if (!account.rows.length) {
        const error = new Error("البريد الإلكتروني أصبح مستخدماً؛ راجع بيانات الطلب قبل الموافقة");
        error.statusCode = 409;
        throw error;
      }
      await client.query("UPDATE private_tutor_applications SET status='approved',review_note=$1,tutor_id=$2,reviewed_at=$3 WHERE id=$4 AND status='pending'", [note, tutorId, now, id]);
      return inserted.rows[0];
    });
    invalidateSessionCache(appRow.email);
    await db.query("INSERT INTO notifications (id,user_email,message,type,created_at) VALUES ($1,$2,$3,$4,$5)", [randomBytes(12).toString("hex"), appRow.email, "تمت الموافقة على طلبك. يمكنك الآن الدخول بحساب المعلم.", "tutor_application", now]).catch(() => {});
    await notifyTutorByEmail(appRow.email, "تمت الموافقة على حساب المعلم الخصوصي", "تمت الموافقة على طلبك 🎉", "تم تفعيل حسابك كمعلم خصوصي. يمكنك الدخول الآن باستخدام إيميلك وكلمة المرور التي اخترتها عند التقديم.");
    res.json({ ok: true, status: "approved", tutor: formatPrivateTutor(tutor) });
  } catch (e) { console.error("tutor application review:", e.message); res.status(e.statusCode || 500).json({ ok: false, msg: e.statusCode ? e.message : "تعذر معالجة الطلب" }); }
});

app.get("/api/admin/private-tutors", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) {
      return res.status(403).json({ ok: false, error: "forbidden" });
    }
    const tutors = await db.query("SELECT * FROM private_tutors ORDER BY created_at DESC");
    const codes = await db.query("SELECT * FROM private_tutor_codes ORDER BY created_at DESC");
    const bookings = await db.query(
      `SELECT b.*, t.name AS tutor_name, t.zoom_url AS tutor_zoom_url, u.full_name AS student_name
       FROM private_tutor_bookings b
       JOIN private_tutors t ON t.id=b.tutor_id
       LEFT JOIN users u ON lower(u.email)=lower(b.student_email)
       ORDER BY COALESCE(NULLIF(b.proposed_date,''),b.requested_date) DESC,
                COALESCE(NULLIF(b.proposed_time,''),b.requested_time) DESC,
                b.created_at DESC
       LIMIT 500`
    );
    const groupSessions = await db.query(
      `SELECT s.id,s.tutor_id,s.session_date,s.start_time,s.duration_minutes,s.status,
              t.name AS tutor_name,t.zoom_url AS tutor_zoom_url,
              COUNT(g.id)::int AS student_count,
              COALESCE(STRING_AGG(DISTINCT COALESCE(NULLIF(u.full_name,''),g.student_email) || ' (' || g.student_email || ')', ', '),'') AS students
       FROM private_tutor_group_slots s
       JOIN private_tutors t ON t.id=s.tutor_id
       JOIN private_tutor_group_bookings g ON g.slot_id=s.id AND g.status='confirmed'
       LEFT JOIN users u ON lower(u.email)=lower(g.student_email)
       GROUP BY s.id,t.name,t.zoom_url
       ORDER BY s.session_date DESC,s.start_time DESC
       LIMIT 300`
    );
    res.json({
      ok: true,
      tutors: tutors.rows.map((t) => ({ ...formatPrivateTutor(t), zoomUrl: t.zoom_url || "" })),
      codes: codes.rows.map((c) => ({
        id: c.id, tutorId: c.tutor_id, code: c.code,
        studentEmail: c.student_email || "", plan: c.plan || "month",
        lessonsRemaining: Number(c.lessons_remaining) || 0, status: c.status,
        expiresAt: Number(c.expires_at) || 0
      })),
      bookings: bookings.rows.map((b) => ({
        id: b.id, tutorId: b.tutor_id, tutorName: b.tutor_name,
        studentEmail: b.student_email, studentName: b.student_name || "",
        dayOfWeek: b.day_of_week,
        timeText: b.time_text, requestedDate: b.requested_date || "",
        requestedTime: b.requested_time || "", proposedDate: b.proposed_date || "",
        proposedTime: b.proposed_time || "", responseNote: b.response_note || "",
        notes: b.notes || "", status: b.status,
        zoomUrl: b.zoom_url || b.tutor_zoom_url || "",
        createdAt: Number(b.created_at) || 0
      })),
      groupSessions: groupSessions.rows.map((s) => ({
        id: s.id, tutorId: s.tutor_id, tutorName: s.tutor_name,
        date: s.session_date || "", time: String(s.start_time || "").slice(0, 5),
        durationMinutes: Number(s.duration_minutes) || 60,
        status: s.status || "", studentCount: Number(s.student_count) || 0,
        students: s.students || "", zoomUrl: s.tutor_zoom_url || ""
      }))
    });
  } catch (e) {
    console.error("private tutors admin list:", e.message);
    res.status(500).json({ ok: false, error: "server_error" });
  }
});

app.post("/api/admin/private-tutors", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) {
      return res.status(403).json({ ok: false, error: "forbidden" });
    }
    const body = req.body || {};
    const name = String(body.name || "").trim().slice(0, 120);
    const bio = String(body.bio || "").trim().slice(0, 2000);
    const subject = String(body.subject || "").trim().slice(0, 120);
    const tutorEmail = String(body.tutorEmail || "").trim().toLowerCase().slice(0, 255);
    const tutorPassword = String(body.tutorPassword || "");
    const zoomUrl = normalizePrivateTutorZoomUrl(body.zoomUrl);
    const imageUrl = String(body.imageUrl || "").trim().slice(0, 1000);
    const videoUrl = String(body.videoUrl || "").trim().slice(0, 12000000);
    const sallaUrl = String(body.sallaUrl || "").trim().slice(0, 1500);
    const lessonPrice = Math.max(0, Number(body.lessonPrice) || 0);
    const monthlyPrice = Math.max(0, Number(body.monthlyPrice) || 0);
    const dailySallaUrl = String(body.dailySallaUrl || "").trim().slice(0, 1500);
    const monthlySallaUrl = String(body.monthlySallaUrl || "").trim().slice(0, 1500);
    const packageSallaUrl = String(body.packageSallaUrl || "").trim().slice(0, 1500);
    const packageLessons = Math.min(100, Math.max(1, Number(body.packageLessons) || 10));
    const freeAccess = body.freeAccess === true || String(body.freeAccess).toLowerCase() === "true";
    if (!name || !subject || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(tutorEmail) || tutorPassword.length < 6) {
      return res.status(400).json({ ok: false, msg: "أدخل الاسم والتخصص وإيميلاً صحيحاً وكلمة مرور من 6 أحرف على الأقل" });
    }
    if (zoomUrl === null) return res.status(400).json({ ok: false, msg: "أدخل رابط Zoom آمنًا يبدأ بـ https:// ومن نطاق zoom.us" });
    if ([sallaUrl, dailySallaUrl, monthlySallaUrl, packageSallaUrl].some((url) => url && !/^https?:\/\//i.test(url))) {
      return res.status(400).json({ ok: false, msg: "رابط سلة غير صحيح" });
    }
    const createdAt = Date.now();
    let result;
    try {
      result = await withDbTransaction(async (client) => {
        const existing = await client.query("SELECT email,is_admin,is_super_admin FROM users WHERE lower(email)=lower($1) FOR UPDATE", [tutorEmail]);
        const existingTutor = await client.query("SELECT id FROM private_tutors WHERE lower(tutor_email)=lower($1) LIMIT 1", [tutorEmail]);
        if (existing.rows.length || existingTutor.rows.length) {
          const error = new Error("الإيميل مستخدم مسبقاً؛ استخدم إيميلاً آخر للمعلم");
          error.code = "TUTOR_EMAIL_TAKEN";
          throw error;
        }
        const inserted = await client.query(
          `INSERT INTO private_tutors
           (id,name,bio,subject,tutor_email,zoom_url,image_url,video_url,lesson_price,monthly_price,
            daily_salla_url,monthly_salla_url,package_salla_url,package_lessons,salla_url,free_access,active,created_at)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,TRUE,$17) RETURNING *`,
          [privateTutorId(), name, bio, subject, tutorEmail, zoomUrl, imageUrl, videoUrl, lessonPrice, monthlyPrice,
            dailySallaUrl, monthlySallaUrl, packageSallaUrl, packageLessons, sallaUrl, freeAccess || monthlyPrice <= 0, createdAt]
        );
        await client.query(
          "INSERT INTO users (email,full_name,password_hash,email_verified,created_at,last_seen) VALUES ($1,$2,$3,TRUE,$4,$4)",
          [tutorEmail, name, hashPassword(tutorPassword), createdAt]
        );
        return inserted;
      });
    } catch (error) {
      if (error.code === "TUTOR_EMAIL_TAKEN" || error.code === "23505") {
        return res.status(409).json({ ok: false, msg: "الإيميل مستخدم مسبقاً؛ استخدم إيميلاً آخر للمعلم" });
      }
      throw error;
    }
    invalidateSessionCache(tutorEmail);
    broadcastEvent({ type: "private_tutors_updated" });
    res.status(201).json({ ok: true, tutor: formatPrivateTutor(result.rows[0]) });
  } catch (e) {
    console.error("private tutor create:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر حفظ المعلم" });
  }
});

app.patch("/api/admin/private-tutors/:id", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) {
      return res.status(403).json({ ok: false, error: "forbidden" });
    }
    const id = String(req.params.id || "");
    const oldResult = await db.query("SELECT * FROM private_tutors WHERE id=$1", [id]);
    if (!oldResult.rows.length) {
      return res.status(404).json({ ok: false, msg: "المعلم غير موجود" });
    }
    const old = oldResult.rows[0], body = req.body || {};
    const name = String(body.name ?? old.name).trim().slice(0, 120);
    const bio = String(body.bio ?? old.bio ?? "").trim().slice(0, 2000);
    const subject = String(body.subject ?? old.subject ?? "").trim().slice(0, 120);
    const tutorEmail = String(body.tutorEmail ?? old.tutor_email ?? "").trim().toLowerCase().slice(0, 255);
    const tutorPassword = String(body.tutorPassword || "");
    const zoomUrl = normalizePrivateTutorZoomUrl(body.zoomUrl ?? old.zoom_url ?? "");
    const imageUrl = String(body.imageUrl ?? old.image_url ?? "").trim().slice(0, 1000);
    const videoUrl = String(body.videoUrl ?? old.video_url ?? "").trim().slice(0, 12000000);
    const sallaUrl = String(body.sallaUrl ?? old.salla_url).trim().slice(0, 1500);
    const lessonPrice = Math.max(0, Number(body.lessonPrice ?? old.lesson_price) || 0);
    const monthlyPrice = Math.max(0, Number(body.monthlyPrice ?? old.monthly_price) || 0);
    const dailySallaUrl = String(body.dailySallaUrl ?? old.daily_salla_url ?? old.salla_url ?? "").trim().slice(0, 1500);
    const monthlySallaUrl = String(body.monthlySallaUrl ?? old.monthly_salla_url ?? old.salla_url ?? "").trim().slice(0, 1500);
    const packageSallaUrl = String(body.packageSallaUrl ?? old.package_salla_url ?? "").trim().slice(0, 1500);
    const packageLessons = Math.min(100, Math.max(1, Number(body.packageLessons ?? old.package_lessons) || 10));
    const freeAccess = body.freeAccess === undefined
      ? !!old.free_access
      : body.freeAccess === true || String(body.freeAccess).toLowerCase() === "true";
    const active = body.active === undefined ? !!old.active : !!body.active;
    if (!name || !subject) {
      return res.status(400).json({ ok: false, msg: "الاسم والتخصص مطلوبان" });
    }
    if (zoomUrl === null) return res.status(400).json({ ok: false, msg: "أدخل رابط Zoom آمنًا يبدأ بـ https:// ومن نطاق zoom.us" });
    if ([sallaUrl, dailySallaUrl, monthlySallaUrl, packageSallaUrl].some((url) => url && !/^https?:\/\//i.test(url))) {
      return res.status(400).json({ ok: false, msg: "رابط سلة غير صحيح" });
    }
    const result = await db.query(
      `UPDATE private_tutors SET name=$1,bio=$2,subject=$3,tutor_email=$4,image_url=$5,
       video_url=$6,lesson_price=$7,monthly_price=$8,daily_salla_url=$9,
       monthly_salla_url=$10,package_salla_url=$11,package_lessons=$12,
        salla_url=$13,free_access=$14,active=$15,zoom_url=$16 WHERE id=$17 RETURNING *`,
      [name, bio, subject, tutorEmail, imageUrl, videoUrl, lessonPrice, monthlyPrice,
        dailySallaUrl, monthlySallaUrl, packageSallaUrl, packageLessons, sallaUrl, freeAccess, active, zoomUrl, id]
    );
    await ensurePrivateTutorAccount(tutorEmail, tutorPassword, name);
    broadcastEvent({ type: "private_tutors_updated" });
    res.json({ ok: true, tutor: formatPrivateTutor(result.rows[0]) });
  } catch (e) {
    console.error("private tutor update:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر تعديل المعلم" });
  }
});

app.patch("/api/admin/private-tutors/:id/zoom-link", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) return res.status(403).json({ ok: false, error: "forbidden" });
    const zoomUrl = normalizePrivateTutorZoomUrl(req.body?.zoomUrl);
    if (zoomUrl === null) return res.status(400).json({ ok: false, msg: "أدخل رابط Zoom آمنًا يبدأ بـ https:// ومن نطاق zoom.us" });
    const result = await db.query("UPDATE private_tutors SET zoom_url=$1 WHERE id=$2 RETURNING id", [zoomUrl, String(req.params.id || "")]);
    if (!result.rows.length) return res.status(404).json({ ok: false, msg: "المعلم غير موجود" });
    broadcastEvent({ type: "private_tutors_updated" });
    res.json({ ok: true, zoomUrl });
  } catch (e) {
    console.error("admin tutor zoom link:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر حفظ رابط Zoom للمعلم" });
  }
});

app.post("/api/admin/private-tutor-codes", async (req, res) => {
  try {
    if (!(await isAdminRequest(req))) {
      return res.status(403).json({ ok: false, error: "forbidden" });
    }
    const tutorId = String(req.body?.tutorId || "");
    const studentEmail = String(req.body?.studentEmail || "").trim().toLowerCase();
    const plan = ["daily", "month", "package"].includes(String(req.body?.plan || ""))
      ? String(req.body.plan) : "month";
    const tutor = await db.query("SELECT * FROM private_tutors WHERE id=$1", [tutorId]);
    if (!tutor.rows.length) {
      return res.status(404).json({ ok: false, msg: "المعلم غير موجود" });
    }
    const defaultDays = plan === "daily" ? 1 : plan === "package" ? 90 : 30;
    const days = Math.min(366, Math.max(1, Number(req.body?.days) || defaultDays));
    const lessons = plan === "daily" ? 1 :
      plan === "package" ? Math.min(100, Math.max(1, Number(req.body?.lessons) || Number(tutor.rows[0].package_lessons) || 10)) : 0;
    let code = privateTutorCode();
    for (let i = 0; i < 5; i++) {
      const exists = await db.query("SELECT 1 FROM private_tutor_codes WHERE code=$1", [code]);
      if (!exists.rows.length) break;
      code = privateTutorCode();
    }
    const result = await db.query(
      `INSERT INTO private_tutor_codes
       (id,tutor_id,code,student_email,plan,lessons_remaining,status,expires_at,created_at)
       VALUES ($1,$2,$3,$4,$5,$6,'available',$7,$8) RETURNING *`,
      [privateTutorId(), tutorId, code, studentEmail || null,
        plan, lessons, Date.now() + days * 86_400_000, Date.now()]
    );
    res.status(201).json({
      ok: true,
      code: {
        id: result.rows[0].id, tutorId, code, studentEmail,
        plan, lessonsRemaining: lessons, expiresAt: Number(result.rows[0].expires_at)
      }
    });
  } catch (e) {
    console.error("private tutor code create:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر إنشاء كود الاشتراك" });
  }
});

app.post("/api/private-tutors/:id/activate", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const tutorId = String(req.params.id || "");
    const code = String(req.body?.code || "").trim().toUpperCase();
    if (!code) return res.status(400).json({ ok: false, msg: "أدخل كود الاشتراك" });
    const found = await db.query(
      `SELECT * FROM private_tutor_codes
       WHERE tutor_id=$1 AND code=$2 AND status='available'
       AND (student_email IS NULL OR student_email=$3)
       AND (expires_at IS NULL OR expires_at>$4) LIMIT 1`,
      [tutorId, code, user.email.toLowerCase(), Date.now()]
    );
    if (!found.rows.length) {
      return res.status(400).json({ ok: false, msg: "الكود غير صحيح أو مستخدم أو منتهي" });
    }
    const result = await db.query(
      `UPDATE private_tutor_codes
       SET status='active',student_email=$1,activated_at=$2
       WHERE id=$3 RETURNING *`,
      [user.email.toLowerCase(), Date.now(), found.rows[0].id]
    );
    res.json({
      ok: true,
      subscription: {
        tutorId, code: result.rows[0].code,
        plan: result.rows[0].plan || "month",
        lessonsRemaining: Number(result.rows[0].lessons_remaining) || 0,
        expiresAt: Number(result.rows[0].expires_at) || 0
      }
    });
  } catch (e) {
    console.error("private tutor activate:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر تفعيل الاشتراك" });
  }
});

async function hasActiveIndividualBookingAt(client, tutorId, date, time) {
  const result = await client.query(
    `SELECT 1 FROM private_tutor_bookings
     WHERE tutor_id=$1
       AND COALESCE(NULLIF(proposed_date,''),requested_date)=$2
       AND COALESCE(NULLIF(proposed_time,''),requested_time)=$3
       AND status IN ('pending','confirmed','proposed')
     LIMIT 1`,
    [tutorId, date, time]
  );
  return result.rows.length > 0;
}

async function hasOpenGroupSlotAt(client, tutorId, date, time) {
  const result = await client.query(
    `SELECT 1 FROM private_tutor_group_slots
     WHERE tutor_id=$1 AND session_date=$2 AND start_time=$3 AND status='open'
     LIMIT 1`,
    [tutorId, date, time]
  );
  return result.rows.length > 0;
}

app.get("/api/private-tutors/:id/availability", async (req, res) => {
  try {
    const tutorId = String(req.params.id || "");
    const from = String(req.query.from || new Date().toISOString().slice(0, 10));
    const to = String(req.query.to || new Date(Date.now() + 45 * 86400000).toISOString().slice(0, 10));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to)) {
      return res.status(400).json({ ok: false, msg: "نطاق التاريخ غير صالح" });
    }
    const tutor = await db.query(
      "SELECT id FROM private_tutors WHERE id=$1 AND active=TRUE AND COALESCE(verification_status,'approved')='approved' LIMIT 1",
      [tutorId]
    );
    if (!tutor.rows.length) return res.status(404).json({ ok: false, msg: "المعلم غير موجود" });
    const rows = await db.query(
      `SELECT COALESCE(NULLIF(proposed_date,''),requested_date) AS date,
              COALESCE(NULLIF(proposed_time,''),requested_time) AS time,status
       FROM private_tutor_bookings
       WHERE tutor_id=$1
         AND COALESCE(NULLIF(proposed_date,''),requested_date) >= $2
         AND COALESCE(NULLIF(proposed_date,''),requested_date) <= $3
         AND status IN ('pending','confirmed','proposed')
       ORDER BY 1,2`,
      [tutorId, from, to]
    );
    res.json({ ok: true, slots: rows.rows.map((slot) => ({
      date: slot.date, time: slot.time, status: slot.status, available: false
    })) });
  } catch (e) {
    console.error("private tutor availability:", e.message);
    res.status(500).json({ ok: false, slots: [] });
  }
});

app.post("/api/private-tutors/:id/bookings", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const tutorId = String(req.params.id || "");
    const requestedDate = String(req.body?.date || req.body?.requestedDate || "").trim().slice(0, 10);
    const requestedTime = String(req.body?.time || req.body?.requestedTime || "").trim().slice(0, 5);
    const notes = String(req.body?.notes || "").trim().slice(0, 500);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(requestedDate) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(requestedTime)) {
      return res.status(400).json({ ok: false, msg: "اختر تاريخاً ووقتاً صالحين" });
    }
    const calendarDay = new Date(requestedDate + "T12:00:00Z");
    if (!Number.isFinite(calendarDay.getTime()) || calendarDay.toISOString().slice(0, 10) !== requestedDate) {
      return res.status(400).json({ ok: false, msg: "التاريخ غير صالح" });
    }
    const earliestParts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Amman", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(new Date(Date.now() + 5 * 60000));
    const earliest = Object.fromEntries(earliestParts.map((part) => [part.type, part.value]));
    const earliestLocal = `${earliest.year}-${earliest.month}-${earliest.day}T${earliest.hour}:${earliest.minute}`;
    if (requestedDate + "T" + requestedTime < earliestLocal) {
      return res.status(400).json({ ok: false, msg: "اختر موعداً يبدأ بعد خمس دقائق على الأقل" });
    }
    const studentEmail = String(user.email || "").trim().toLowerCase();
    const bookingId = privateTutorId();
    const dayOfWeek = new Intl.DateTimeFormat("ar", { weekday: "long", timeZone: "Asia/Amman" }).format(calendarDay);
    const result = await withDbTransaction(async (client) => {
      const tutor = await client.query(
        "SELECT id,name,tutor_email FROM private_tutors WHERE id=$1 AND active=TRUE AND COALESCE(verification_status,'approved')='approved' FOR UPDATE",
        [tutorId]
      );
      if (!tutor.rows.length) {
        const error = new Error("tutor_not_found");
        error.code = "TUTOR_NOT_FOUND";
        throw error;
      }
      const occupied = await client.query(
        `SELECT id FROM private_tutor_bookings
         WHERE tutor_id=$1
           AND COALESCE(NULLIF(proposed_date,''),requested_date)=$2
           AND COALESCE(NULLIF(proposed_time,''),requested_time)=$3
           AND status IN ('pending','confirmed','proposed')
         LIMIT 1`,
        [tutorId, requestedDate, requestedTime]
      );
      if (occupied.rows.length) {
        const error = new Error("slot_taken");
        error.code = "TUTOR_SLOT_TAKEN";
        throw error;
      }
      if (await hasOpenGroupSlotAt(client, tutorId, requestedDate, requestedTime)) {
        const error = new Error("slot_taken");
        error.code = "TUTOR_SLOT_TAKEN";
        throw error;
      }
      const booking = await client.query(
        `INSERT INTO private_tutor_bookings
         (id,tutor_id,student_email,day_of_week,time_text,requested_date,requested_time,notes,status,created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$5,$7,'pending',$8) RETURNING *`,
        [bookingId, tutorId, studentEmail, dayOfWeek, requestedTime, requestedDate, notes, Date.now()]
      );
      return { booking: booking.rows[0], tutor: tutor.rows[0] };
    });
    const safeTutorName = tutorEmailHtmlText(result.tutor.name);
    const safeStudentEmail = tutorEmailHtmlText(studentEmail);
    const safeNotes = tutorEmailHtmlText(notes || "لا توجد ملاحظات");
    const message = `طلب حجز جديد: ${result.tutor.name} — ${requestedDate} الساعة ${requestedTime}.`;
    const emailMessage = `طلب حجز جديد: ${safeTutorName} — ${requestedDate} الساعة ${requestedTime}.`;
    const now = Date.now();
    await Promise.all([
      db.query("INSERT INTO notifications (id,user_email,message,type,created_at) VALUES ($1,$2,$3,$4,$5)", [randomBytes(12).toString("hex"), studentEmail, "تم إرسال طلب الحجز وينتظر موافقة المعلم.", "tutor_booking", now]).catch(() => {}),
      result.tutor.tutor_email ? db.query("INSERT INTO notifications (id,user_email,message,type,created_at) VALUES ($1,$2,$3,$4,$5)", [randomBytes(12).toString("hex"), result.tutor.tutor_email, message, "tutor_booking", now]).catch(() => {}) : Promise.resolve(),
      result.tutor.tutor_email ? notifyTutorByEmail(result.tutor.tutor_email, "طلب حجز درس جديد", "طلب حجز جديد", `${emailMessage}<br>الطالب: ${safeStudentEmail}<br>الملاحظة: ${safeNotes}`) : Promise.resolve(),
      notifyTutorByEmail(studentEmail, "تأكيد استلام طلب الحجز", "تم استلام طلبك", `${emailMessage}<br>سيصلك إشعار عند رد المعلم.`)
    ]);
    res.status(201).json({
      ok: true,
      booking: {
        id: result.booking.id, dayOfWeek, timeText: requestedTime,
        requestedDate, requestedTime, notes, status: "pending"
      }
    });
  } catch (e) {
    if (e.code === "TUTOR_NOT_FOUND") return res.status(404).json({ ok: false, msg: "المعلم غير متاح حالياً" });
    if (e.code === "TUTOR_SLOT_TAKEN") return res.status(409).json({ ok: false, msg: "هذا الموعد حُجز للتو. اختر وقتاً آخر." });
    console.error("private tutor booking:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر حفظ الموعد" });
  }
});

app.get("/api/private-tutors/:id/bookings", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const tutorId = String(req.params.id || "");
    const rows = await db.query(
      `SELECT b.id,b.day_of_week,b.time_text,b.requested_date,b.requested_time,
              b.proposed_date,b.proposed_time,b.response_note,b.notes,b.status,b.created_at,
               r.rating AS student_rating,r.review AS student_review,
               CASE WHEN b.status='confirmed' THEN COALESCE(NULLIF(b.zoom_url,''),t.zoom_url,'') ELSE '' END AS zoom_url
       FROM private_tutor_bookings b
        JOIN private_tutors t ON t.id=b.tutor_id
       LEFT JOIN private_tutor_ratings r ON r.booking_id=b.id
       WHERE b.tutor_id=$1 AND b.student_email=$2
       ORDER BY b.created_at DESC LIMIT 50`,
      [tutorId, String(user.email || "").toLowerCase()]
    );
    res.json({
      ok: true,
      bookings: rows.rows.map((b) => ({
        id: b.id, dayOfWeek: b.day_of_week, timeText: b.time_text,
        requestedDate: b.requested_date || "", requestedTime: b.requested_time || "",
        proposedDate: b.proposed_date || "", proposedTime: b.proposed_time || "",
        responseNote: b.response_note || "", notes: b.notes || "",
        status: b.status, rating: Number(b.student_rating) || 0,
        review: b.student_review || "", zoomUrl: b.zoom_url || "",
        createdAt: Number(b.created_at) || 0
      }))
    });
  } catch (e) {
    console.error("private tutor student bookings:", e.message);
    res.status(500).json({ ok: false, bookings: [] });
  }
});

app.patch("/api/private-tutor-bookings/:bookingId/zoom-link", async (req, res) => {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const zoomUrl = normalizePrivateTutorZoomUrl(req.body?.zoomUrl);
    if (zoomUrl === null) return res.status(400).json({ ok: false, msg: "أدخل رابط Zoom آمنًا يبدأ بـ https:// ومن نطاق zoom.us" });
    const bookingId = String(req.params.bookingId || "");
    const booking = await db.query(
      `SELECT b.id,b.status,t.tutor_email
       FROM private_tutor_bookings b
       JOIN private_tutors t ON t.id=b.tutor_id
       WHERE b.id=$1 LIMIT 1`,
      [bookingId]
    );
    if (!booking.rows.length) return res.status(404).json({ ok: false, msg: "الحجز غير موجود" });
    if (String(booking.rows[0].tutor_email || "").toLowerCase() !== String(user.email || "").toLowerCase()) {
      return res.status(403).json({ ok: false, msg: "غير مصرح" });
    }
    if (booking.rows[0].status !== "confirmed") {
      return res.status(409).json({ ok: false, msg: "يمكن إضافة رابط Zoom بعد تأكيد الموعد فقط" });
    }
    await db.query("UPDATE private_tutor_bookings SET zoom_url=$1 WHERE id=$2", [zoomUrl, bookingId]);
    res.json({ ok: true, zoomUrl });
  } catch (e) {
    console.error("private tutor booking zoom link:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر حفظ رابط Zoom للحصة" });
  }
});

async function updatePrivateTutorBooking(req, res) {
  try {
    const user = await privateTutorUser(req);
    if (!user) return res.status(401).json({ ok: false, msg: "سجل الدخول أولاً" });
    const bookingId = String(req.params.bookingId || "");
    const found = await db.query(
      `SELECT b.*,t.tutor_email,t.name AS tutor_name
       FROM private_tutor_bookings b
       JOIN private_tutors t ON t.id=b.tutor_id
       WHERE b.id=$1 LIMIT 1`,
      [bookingId]
    );
    if (!found.rows.length) return res.status(404).json({ ok: false, msg: "الحجز غير موجود" });
    const booking = found.rows[0];
    const tutorEmail = String(booking.tutor_email || "").toLowerCase();
    if (tutorEmail !== String(user.email || "").toLowerCase()) {
      return res.status(403).json({ ok: false, msg: "غير مصرح" });
    }
    if (!["pending", "proposed"].includes(String(booking.status || ""))) {
      return res.status(409).json({ ok: false, msg: "تمت معالجة هذا الحجز مسبقاً" });
    }
    const action = String(req.body?.action || "").toLowerCase();
    const status = action === "approve" ? "confirmed" :
      action === "propose" ? "proposed" :
      action === "reject" ? "rejected" : "";
    if (!status) return res.status(400).json({ ok: false, msg: "الإجراء غير صحيح" });
    const submittedDate = String(req.body?.proposedDate || "").trim().slice(0, 10);
    const submittedTime = String(req.body?.proposedTime || "").trim().slice(0, 5);
    const responseNote = String(req.body?.responseNote || "").trim().slice(0, 500);
    const selectedDate = status === "confirmed"
      ? (submittedDate || String(booking.proposed_date || booking.requested_date || "").slice(0, 10))
      : submittedDate;
    const selectedTime = status === "confirmed"
      ? (submittedTime || String(booking.proposed_time || booking.requested_time || "").slice(0, 5))
      : submittedTime;
    if ((status === "proposed" || status === "confirmed") &&
        (!/^\d{4}-\d{2}-\d{2}$/.test(selectedDate) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(selectedTime))) {
      return res.status(400).json({ ok: false, msg: "اختر تاريخ ووقت الدرس" });
    }
    if (status === "confirmed" || status === "proposed") {
      const dateCheck = new Date(selectedDate + "T12:00:00Z");
      if (!Number.isFinite(dateCheck.getTime()) || dateCheck.toISOString().slice(0, 10) !== selectedDate) {
        return res.status(400).json({ ok: false, msg: "تاريخ الدرس غير صالح" });
      }
      if (status === "confirmed") {
        const parts = new Intl.DateTimeFormat("en-CA", {
          timeZone: "Asia/Amman", year: "numeric", month: "2-digit", day: "2-digit",
          hour: "2-digit", minute: "2-digit", hourCycle: "h23"
        }).formatToParts(new Date(Date.now() + 5 * 60000));
        const local = Object.fromEntries(parts.map((part) => [part.type, part.value]));
        if (selectedDate + "T" + selectedTime < `${local.year}-${local.month}-${local.day}T${local.hour}:${local.minute}`) {
          return res.status(400).json({ ok: false, msg: "اختر موعداً مستقبلياً" });
        }
      }
    }
    const selectedDay = status === "confirmed"
      ? new Intl.DateTimeFormat("ar", { weekday: "long", timeZone: "Asia/Amman" }).format(new Date(selectedDate + "T12:00:00Z"))
      : booking.day_of_week;
    const result = await withDbTransaction(async (client) => {
      await client.query("SELECT id FROM private_tutors WHERE id=$1 FOR UPDATE", [booking.tutor_id]);
      const current = await client.query(
        "SELECT status FROM private_tutor_bookings WHERE id=$1 FOR UPDATE",
        [bookingId]
      );
      if (!current.rows.length || !["pending", "proposed"].includes(current.rows[0].status)) {
        const error = new Error("booking_already_processed");
        error.code = "TUTOR_BOOKING_PROCESSED";
        throw error;
      }
      if (status === "proposed" || status === "confirmed") {
        if (await hasOpenGroupSlotAt(client, booking.tutor_id, selectedDate, selectedTime)) {
          const error = new Error("slot_taken");
          error.code = "TUTOR_SLOT_TAKEN";
          throw error;
        }
        const occupied = await client.query(
          `SELECT id FROM private_tutor_bookings
           WHERE tutor_id=$1 AND id<>$2
             AND COALESCE(NULLIF(proposed_date,''),requested_date)=$3
             AND COALESCE(NULLIF(proposed_time,''),requested_time)=$4
             AND status IN ('pending','confirmed','proposed')
           LIMIT 1`,
          [booking.tutor_id, bookingId, selectedDate, selectedTime]
        );
        if (occupied.rows.length) {
          const error = new Error("slot_taken");
          error.code = "TUTOR_SLOT_TAKEN";
          throw error;
        }
      }
      const bookingUpdate = await client.query(
        `UPDATE private_tutor_bookings
         SET status=$1,
             day_of_week=CASE WHEN $1='confirmed' THEN $2 ELSE day_of_week END,
             time_text=CASE WHEN $1='confirmed' THEN $4 ELSE time_text END,
             requested_date=CASE WHEN $1='confirmed' THEN $3 ELSE requested_date END,
             requested_time=CASE WHEN $1='confirmed' THEN $4 ELSE requested_time END,
             proposed_date=CASE WHEN $1='proposed' THEN $3 ELSE '' END,
             proposed_time=CASE WHEN $1='proposed' THEN $4 ELSE '' END,
             response_note=$5,responded_at=$6
         WHERE id=$7 RETURNING *`,
        [status, selectedDay, selectedDate, selectedTime, responseNote, Date.now(), bookingId]
      );
      let room = null;
      let roomCreated = false;
      if (status === "confirmed" && bookingUpdate.rows.length) {
        const existingRoom = await client.query(
          "SELECT * FROM private_tutor_rooms WHERE booking_id=$1 AND status IN ('waiting','active') ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
          [bookingId]
        );
        if (existingRoom.rows.length) {
          room = existingRoom.rows[0];
        } else {
          const createdRoom = await client.query(
            `INSERT INTO private_tutor_rooms
             (id,tutor_id,booking_id,student_email,tutor_email,status,created_at)
             VALUES ($1,$2,$3,$4,$5,'waiting',$6) RETURNING *`,
            [privateTutorId(),booking.tutor_id,bookingId,String(booking.student_email||"").toLowerCase(),tutorEmail,Date.now()]
          );
          room = createdRoom.rows[0] || null;
          roomCreated = !!room;
        }
      }
      return { booking: bookingUpdate.rows[0], room, roomCreated };
    });
    const bookingDate = status === "proposed" ? selectedDate : status === "confirmed" ? selectedDate : booking.requested_date;
    const bookingTime = status === "proposed" ? selectedTime : status === "confirmed" ? selectedTime : booking.requested_time;
    const updateMessage = status === "confirmed"
      ? `تمت الموافقة على شرحك مع المعلم ${booking.tutor_name || "المعلم"} بتاريخ ${bookingDate} الساعة ${bookingTime}.`
      : status === "proposed"
        ? `اقترح المعلم ${booking.tutor_name || ""} موعداً جديداً بتاريخ ${bookingDate} الساعة ${bookingTime}.`
        : `اعتذر المعلم ${booking.tutor_name || ""} عن الموعد ${booking.requested_date} الساعة ${booking.requested_time}.`;
    const safeBookingDate = tutorEmailHtmlText(bookingDate);
    const safeBookingTime = tutorEmailHtmlText(bookingTime);
    const safeTutorName = tutorEmailHtmlText(booking.tutor_name || "المعلم");
    const emailUpdateMessage = status === "confirmed"
      ? `تمت الموافقة على شرحك مع المعلم ${safeTutorName} بتاريخ ${safeBookingDate} الساعة ${safeBookingTime}.`
      : status === "proposed"
        ? `اقترح المعلم ${safeTutorName} موعداً جديداً بتاريخ ${safeBookingDate} الساعة ${safeBookingTime}.`
        : `اعتذر المعلم ${safeTutorName} عن الموعد ${tutorEmailHtmlText(booking.requested_date)} الساعة ${tutorEmailHtmlText(booking.requested_time)}.`;
    const notificationAt = Date.now();
    if (result.roomCreated && result.room) {
      await notifyPrivateTutorRoom(result.room, { name: booking.tutor_name || "المعلم" }, false)
        .catch((error) => console.error("private tutor booking room notification:", error.message));
    }
    await Promise.all([
      db.query("INSERT INTO notifications (id,user_email,message,type,action_url,created_at) VALUES ($1,$2,$3,$4,$5,$6)", [randomBytes(12).toString("hex"), booking.student_email, updateMessage, "tutor_booking", status === "confirmed" ? `tutor-booking:${booking.tutor_id}:${bookingId}` : "", notificationAt]).catch(() => {}),
      notifyTutorByEmail(booking.student_email, "تحديث موعد الدرس", "تحديث الحجز", emailUpdateMessage),
      tutorEmail ? notifyTutorByEmail(tutorEmail, "تم تحديث موعد الدرس", "تم تحديث الحجز", emailUpdateMessage) : Promise.resolve()
    ]);
    res.json({
      ok: true,
      booking: {
        id: result.booking.id, status: result.booking.status,
        proposedDate: result.booking.proposed_date || "",
        proposedTime: result.booking.proposed_time || "",
        responseNote: result.booking.response_note || "",
        roomId: result.room?.id || ""
      }
    });
  } catch (e) {
    if (e.code === "TUTOR_SLOT_TAKEN") return res.status(409).json({ ok: false, msg: "الموعد المقترح محجوز مسبقاً. اختر وقتاً آخر." });
    if (e.code === "TUTOR_BOOKING_PROCESSED") return res.status(409).json({ ok: false, msg: "تمت معالجة هذا الحجز من قبل. حدّث الصفحة." });
    console.error("private tutor booking response:", e.message);
    res.status(500).json({ ok: false, msg: "تعذر تحديث الحجز" });
  }
}

app.patch("/api/admin/private-tutor-bookings/:bookingId", updatePrivateTutorBooking);
app.patch("/api/private-tutor-bookings/:bookingId", updatePrivateTutorBooking);



// ══════════════════════════════════════════════════════════════
// نظام الدروس المباشرة: WebRTC signaling + chat + recordings
// الفيديو ينتقل مباشرة بين الطرفين عبر WebRTC، والسيرفر يمرر الإشارات فقط.
// ══════════════════════════════════════════════════════════════
const tutorRoomClients=new Map();
const tutorRoomParticipants=new Map();
const tutorId=()=>"ROOM-"+randomBytes(12).toString("hex");
const tutorMsgId=()=>"MSG-"+randomBytes(12).toString("hex");
const tutorRecId=()=>"REC-"+randomBytes(12).toString("hex");
const participantId=()=>"P-"+randomBytes(10).toString("hex");
function tutorAdmin(u){return !!(u&&(u.is_admin||u.is_super_admin||u.is_moderator||u.email===process.env.ADMIN_EMAIL));}
function sseRoom(res,event,data){try{res.write("event: "+event+"\ndata: "+JSON.stringify(data)+"\n\n");return true;}catch{return false;}}
function emitRoom(room,event,data,except){const m=tutorRoomClients.get(room);if(!m)return;for(const [id,res] of m){if(id!==except&&!sseRoom(res,event,data))m.delete(id);}}
function roomView(r){return {id:r.id,tutorId:r.tutor_id,bookingId:r.booking_id||null,groupSlotId:r.group_slot_id||null,studentEmail:r.student_email,tutorEmail:r.tutor_email||"",status:r.status,startedAt:Number(r.started_at)||0,endedAt:Number(r.ended_at)||0,createdAt:Number(r.created_at)||0};}
async function notifyPrivateTutorRoom(room,tutor,waiting){
  if(!room?.student_email||!room?.booking_id)return false;
  const state=waiting?"waiting":"ready";
  const actionUrl=`tutor-live:${room.tutor_id}:${room.booking_id}:${room.id}:${state}`;
  const tutorName=String(tutor?.name||"المعلم");
  const message=waiting
    ? `المعلم ${tutorName} بانتظارك الآن في المحاضرة المباشرة.`
    : `أنشأ المعلم ${tutorName} محاضرة مباشرة وأرسل لك دعوة للانضمام.`;
  const inserted=await db.query(
    `INSERT INTO notifications (id,user_email,message,type,action_url,created_at)
     SELECT $1,$2,$3,$4,$5,$6
     WHERE NOT EXISTS (SELECT 1 FROM notifications WHERE action_url=$5)
     RETURNING id`,
    [randomBytes(12).toString("hex"),String(room.student_email).toLowerCase(),message,waiting?"tutor_live_waiting":"tutor_live_invitation",actionUrl,Date.now()]
  );
  if(inserted.rows.length&&waiting){
    const siteUrl=tutorEmailHtmlText(String(process.env.PUBLIC_SITE_URL||process.env.FRONTEND_URL||"https://aplus.blog").replace(/\/$/,""));
    const safeTutorName=tutorEmailHtmlText(tutorName);
    notifyTutorByEmail(
      String(room.student_email).toLowerCase(),
      "المعلم بانتظارك في المحاضرة",
      "محاضرتك المباشرة جاهزة",
      `المعلم ${safeTutorName} بانتظارك الآن. افتح منصة A+ على ${siteUrl} وسجّل الدخول للانضمام إلى المحاضرة.`
    ).catch(error=>console.error("private tutor invitation email:",error.message));
  }
  return inserted.rows.length>0;
}
async function tutorAccess(req,tutor){
  const user=await privateTutorUser(req);if(!user)return {user:null,role:null,tutor:null};
  const q=await db.query("SELECT * FROM private_tutors WHERE id=$1 AND active=TRUE LIMIT 1",[tutor]);const row=q.rows[0]||null;
  if(!row)return {user,role:null,tutor:null};
  if(tutorAdmin(user))return {user,role:"admin",tutor:row};
  if(row.tutor_email&&String(row.tutor_email).toLowerCase()===String(user.email).toLowerCase())return {user,role:"tutor",tutor:row};
  const access=await tutorPaymentPlan(tutor,String(user.email).toLowerCase());
  if(access.active)return {user,role:"student",tutor:row};
  const booking=await db.query(
    `SELECT 1 FROM private_tutor_bookings
     WHERE tutor_id=$1 AND student_email=$2 AND status IN ('pending','confirmed')
     ORDER BY created_at DESC LIMIT 1`,
    [tutor,String(user.email).toLowerCase()]
  );
  return {user,role:booking.rows.length?"student":null,tutor:row};
}
async function roomAccess(req,id){
  const q=await db.query("SELECT * FROM private_tutor_rooms WHERE id=$1 LIMIT 1",[id]);const room=q.rows[0]||null;
  if(!room)return {room:null,user:null,role:null,tutor:null};
  const a=await tutorAccess(req,room.tutor_id);
  if(a.user&&room.group_slot_id&&a.role!=="tutor"&&a.role!=="admin"){
    const member=await db.query(
      `SELECT 1 FROM private_tutor_group_bookings b
       JOIN private_tutor_group_slots s ON s.id=b.slot_id
       WHERE b.slot_id=$1 AND lower(b.student_email)=lower($2)
         AND b.status='confirmed' AND s.status='open' LIMIT 1`,
      [room.group_slot_id,String(a.user.email||"")]
    );
    if(member.rows.length)a.role="student";
    else a.role=null;
  }else if(a.role==="student"&&String(a.user.email||"").toLowerCase()!==String(room.student_email||"").toLowerCase()){
    return {room,user:a.user,role:null,tutor:a.tutor};
  }
  return {...a,room};
}

function tutorGroupSlotIsFuture(date,time,leadMinutes){
  const parts=new Intl.DateTimeFormat("en-CA",{
    timeZone:"Asia/Amman",year:"numeric",month:"2-digit",day:"2-digit",
    hour:"2-digit",minute:"2-digit",hourCycle:"h23"
  }).formatToParts(new Date(Date.now()+Math.max(0,Number(leadMinutes)||0)*60000));
  const now=Object.fromEntries(parts.map(part=>[part.type,part.value]));
  return String(date)+"T"+String(time) >= `${now.year}-${now.month}-${now.day}T${now.hour}:${now.minute}`;
}

function validTutorGroupSlot(date,time,duration,capacity){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(String(date||""))||!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(String(time||"")))return false;
  const parsed=new Date(String(date)+"T12:00:00Z");
  return Number.isFinite(parsed.getTime())&&parsed.toISOString().slice(0,10)===date&&
    Number.isInteger(Number(duration))&&Number(duration)>=15&&Number(duration)<=240&&
    Number.isInteger(Number(capacity))&&Number(capacity)>=2&&Number(capacity)<=6;
}

app.get("/api/private-tutors/:id/group-slots",async(req,res)=>{
  try{
    const tutorId=String(req.params.id||"");
    const from=String(req.query.from||new Date().toISOString().slice(0,10));
    const to=String(req.query.to||new Date(Date.now()+60*86400000).toISOString().slice(0,10));
    if(!/^\d{4}-\d{2}-\d{2}$/.test(from)||!/^\d{4}-\d{2}-\d{2}$/.test(to))return res.status(400).json({ok:false,msg:"نطاق التاريخ غير صالح"});
    const user=await privateTutorUser(req);
    const q=await db.query(
      `SELECT s.id,s.session_date,s.start_time,s.duration_minutes,s.capacity,s.status,
        COUNT(b.id) FILTER(WHERE b.status='confirmed')::int AS booked_count,
        BOOL_OR(lower(b.student_email)=lower($4)) FILTER(WHERE b.status='confirmed') AS booked_by_me
       FROM private_tutor_group_slots s
       LEFT JOIN private_tutor_group_bookings b ON b.slot_id=s.id
       WHERE s.tutor_id=$1 AND s.status='open' AND s.session_date >= $2 AND s.session_date <= $3
       GROUP BY s.id
       ORDER BY s.session_date,s.start_time`,
      [tutorId,from,to,String(user?.email||"").toLowerCase()]
    );
    res.json({ok:true,slots:q.rows.map(x=>({
      id:x.id,date:x.session_date,time:String(x.start_time).slice(0,5),
      durationMinutes:Number(x.duration_minutes)||60,capacity:Number(x.capacity)||5,
      bookedCount:Number(x.booked_count)||0,
      seatsRemaining:Math.max(0,Number(x.capacity||0)-Number(x.booked_count||0)),
      bookedByMe:!!x.booked_by_me
    })).filter(x=>tutorGroupSlotIsFuture(x.date,x.time,0))});
  }catch(e){console.error("group slots list:",e.message);res.status(500).json({ok:false,slots:[]});}
});

app.get("/api/private-tutors/:id/group-slots/manage",async(req,res)=>{
  try{
    const access=await tutorAccess(req,String(req.params.id||""));
    if(!access.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
    if(access.role!=="tutor"&&access.role!=="admin")return res.status(403).json({ok:false,msg:"هذه الصفحة للمعلم فقط"});
    const slots=await db.query(
      `SELECT s.id,s.session_date,s.start_time,s.duration_minutes,s.capacity,s.status,s.created_at,
        COUNT(b.id) FILTER(WHERE b.status='confirmed')::int AS booked_count,
        r.id AS room_id,r.status AS room_status
       FROM private_tutor_group_slots s
       LEFT JOIN private_tutor_group_bookings b ON b.slot_id=s.id
       LEFT JOIN private_tutor_rooms r ON r.group_slot_id=s.id AND r.status IN ('waiting','active')
       WHERE s.tutor_id=$1
       GROUP BY s.id,r.id
       ORDER BY s.session_date DESC,s.start_time DESC LIMIT 100`,
      [String(req.params.id||"")]
    );
    const bookings=await db.query(
      `SELECT b.id,b.slot_id,b.student_email,b.status,b.created_at,u.full_name,
              s.session_date,s.start_time
       FROM private_tutor_group_bookings b
       JOIN private_tutor_group_slots s ON s.id=b.slot_id
       LEFT JOIN users u ON lower(u.email)=lower(b.student_email)
       WHERE b.tutor_id=$1 AND b.status='confirmed'
       ORDER BY s.session_date,s.start_time,b.created_at`,
      [String(req.params.id||"")]
    );
    res.json({ok:true,slots:slots.rows.map(x=>({
      id:x.id,date:x.session_date,time:String(x.start_time).slice(0,5),
      durationMinutes:Number(x.duration_minutes)||60,capacity:Number(x.capacity)||5,
      bookedCount:Number(x.booked_count)||0,status:x.status,roomId:x.room_id||"",
      roomStatus:x.room_status||""
    })),bookings:bookings.rows.map(x=>({
      id:x.id,slotId:x.slot_id,studentEmail:x.student_email,
      studentName:x.full_name||"طالب",status:x.status,date:x.session_date,
      time:String(x.start_time).slice(0,5)
    }))});
  }catch(e){console.error("group slots manage:",e.message);res.status(500).json({ok:false,msg:"تعذر تحميل مواعيد الحصص"});}
});

app.post("/api/private-tutors/:id/group-slots",async(req,res)=>{
  try{
    const access=await tutorAccess(req,String(req.params.id||""));
    if(!access.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
    if(access.role!=="tutor"&&access.role!=="admin")return res.status(403).json({ok:false,msg:"هذه الصفحة للمعلم فقط"});
    const date=String(req.body?.date||"").slice(0,10),time=String(req.body?.time||"").slice(0,5);
    const duration=Number(req.body?.durationMinutes)||60,capacity=Number(req.body?.capacity)||5;
    if(!validTutorGroupSlot(date,time,duration,capacity))return res.status(400).json({ok:false,msg:"تحقق من التاريخ والوقت والسعة (طالبان إلى 6 طلاب)"});
    if(!tutorGroupSlotIsFuture(date,time,5))return res.status(400).json({ok:false,msg:"اختر موعداً يبدأ بعد خمس دقائق"});
    const id=privateTutorId(),now=Date.now(),tutorId=String(req.params.id||"");
    const q=await withDbTransaction(async client=>{
      await client.query("SELECT id FROM private_tutors WHERE id=$1 FOR UPDATE",[tutorId]);
      if(await hasActiveIndividualBookingAt(client,tutorId,date,time))
        throw Object.assign(new Error("appointment_conflict"),{code:"GROUP_BOOKING_CONFLICT"});
      return client.query(
        `INSERT INTO private_tutor_group_slots
         (id,tutor_id,session_date,start_time,duration_minutes,capacity,status,created_at,updated_at)
         VALUES($1,$2,$3,$4,$5,$6,'open',$7,$7) RETURNING *`,
        [id,tutorId,date,time,duration,capacity,now]
      );
    });
    res.status(201).json({ok:true,slot:{id:q.rows[0].id,date:q.rows[0].session_date,time:String(q.rows[0].start_time).slice(0,5),durationMinutes:duration,capacity}});
  }catch(e){
    if(e.code==="GROUP_BOOKING_CONFLICT")return res.status(409).json({ok:false,msg:"يوجد حجز فردي بهذا الوقت؛ اختر وقتاً آخر"});
    if(e.code==="23505")return res.status(409).json({ok:false,msg:"لديك حصة أخرى بهذا الموعد"});
    console.error("group slot create:",e.message);res.status(500).json({ok:false,msg:"تعذر إضافة الموعد"});
  }
});

app.patch("/api/private-tutor/group-slots/:slotId",async(req,res)=>{
  try{
    const slotId=String(req.params.slotId||"");
    const found=await db.query("SELECT * FROM private_tutor_group_slots WHERE id=$1 LIMIT 1",[slotId]);
    if(!found.rows.length)return res.status(404).json({ok:false,msg:"الموعد غير موجود"});
    const slot=found.rows[0],access=await tutorAccess(req,slot.tutor_id);
    if(!access.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
    if(access.role!=="tutor"&&access.role!=="admin")return res.status(403).json({ok:false,msg:"غير مصرح"});
    const date=String(req.body?.date||slot.session_date).slice(0,10);
    const time=String(req.body?.time||slot.start_time).slice(0,5);
    const duration=Number(req.body?.durationMinutes)||Number(slot.duration_minutes)||60;
    const capacity=Number(req.body?.capacity)||Number(slot.capacity)||5;
    if(!validTutorGroupSlot(date,time,duration,capacity))return res.status(400).json({ok:false,msg:"تحقق من التاريخ والوقت والسعة (طالبان إلى 6 طلاب)"});
    if(!tutorGroupSlotIsFuture(date,time,5))return res.status(400).json({ok:false,msg:"اختر موعداً يبدأ بعد خمس دقائق"});
    const result=await withDbTransaction(async client=>{
      await client.query("SELECT id FROM private_tutors WHERE id=$1 FOR UPDATE",[slot.tutor_id]);
      const locked=await client.query("SELECT * FROM private_tutor_group_slots WHERE id=$1 FOR UPDATE",[slotId]);
      if(!locked.rows.length)return null;
      const current=locked.rows[0];
      if(await hasActiveIndividualBookingAt(client,slot.tutor_id,date,time))
        throw Object.assign(new Error("appointment_conflict"),{code:"GROUP_BOOKING_CONFLICT"});
      const room=await client.query("SELECT status FROM private_tutor_rooms WHERE group_slot_id=$1 AND status IN ('waiting','active') LIMIT 1",[slotId]);
      if(room.rows.length)throw Object.assign(new Error("room_active"),{code:"GROUP_ROOM_ACTIVE"});
      const count=await client.query("SELECT COUNT(*)::int AS n FROM private_tutor_group_bookings WHERE slot_id=$1 AND status='confirmed'",[slotId]);
      if(capacity<Number(count.rows[0]?.n||0))throw Object.assign(new Error("capacity_below_bookings"),{code:"GROUP_CAPACITY_LOW"});
      const duplicate=await client.query("SELECT id FROM private_tutor_group_slots WHERE tutor_id=$1 AND id<>$2 AND session_date=$3 AND start_time=$4 AND status='open' LIMIT 1",[slot.tutor_id,slotId,date,time]);
      if(duplicate.rows.length)throw Object.assign(new Error("duplicate"),{code:"GROUP_SLOT_DUPLICATE"});
      return client.query("UPDATE private_tutor_group_slots SET session_date=$1,start_time=$2,duration_minutes=$3,capacity=$4,updated_at=$5 WHERE id=$6 RETURNING *",[date,time,duration,capacity,Date.now(),slotId]);
    });
    if(!result)return res.status(404).json({ok:false,msg:"الموعد غير موجود"});
    if(date!==slot.session_date||time!==String(slot.start_time).slice(0,5)){
      const note=`غيّر المعلم موعد الحصة الجماعية إلى ${date} الساعة ${time}.`;
      const members=await db.query("SELECT student_email FROM private_tutor_group_bookings WHERE slot_id=$1 AND status='confirmed'",[slotId]);
      await Promise.all(members.rows.map(member=>db.query("INSERT INTO notifications(id,user_email,message,type,created_at) VALUES($1,$2,$3,'tutor_group_slot',$4)",[randomBytes(12).toString("hex"),member.student_email,note,Date.now()]).catch(()=>{})));
    }
    res.json({ok:true,slot:{id:slotId,date,time,durationMinutes:duration,capacity}});
  }catch(e){
    if(e.code==="GROUP_BOOKING_CONFLICT")return res.status(409).json({ok:false,msg:"يوجد حجز فردي بهذا الوقت؛ اختر وقتاً آخر"});
    if(e.code==="GROUP_ROOM_ACTIVE")return res.status(409).json({ok:false,msg:"لا يمكن تعديل الموعد أثناء وجود محاضرة مباشرة"});
    if(e.code==="GROUP_CAPACITY_LOW")return res.status(409).json({ok:false,msg:"السعة أقل من عدد الطلاب المسجلين"});
    if(e.code==="GROUP_SLOT_DUPLICATE"||e.code==="23505")return res.status(409).json({ok:false,msg:"لديك حصة أخرى بهذا الموعد"});
    console.error("group slot update:",e.message);res.status(500).json({ok:false,msg:"تعذر تعديل الموعد"});
  }
});

app.delete("/api/private-tutor/group-slots/:slotId",async(req,res)=>{
  try{
    const slotId=String(req.params.slotId||"");
    const found=await db.query("SELECT * FROM private_tutor_group_slots WHERE id=$1 LIMIT 1",[slotId]);
    if(!found.rows.length)return res.status(404).json({ok:false,msg:"الموعد غير موجود"});
    const slot=found.rows[0],access=await tutorAccess(req,slot.tutor_id);
    if(!access.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
    if(access.role!=="tutor"&&access.role!=="admin")return res.status(403).json({ok:false,msg:"غير مصرح"});
    const room=await db.query("SELECT id FROM private_tutor_rooms WHERE group_slot_id=$1 AND status IN ('waiting','active') LIMIT 1",[slotId]);
    if(room.rows.length)return res.status(409).json({ok:false,msg:"أنه المحاضرة المباشرة قبل إلغاء الموعد"});
    const members=await db.query("SELECT student_email FROM private_tutor_group_bookings WHERE slot_id=$1 AND status='confirmed'",[slotId]);
    await withDbTransaction(async client=>{
      await client.query("UPDATE private_tutor_group_slots SET status='cancelled',updated_at=$1 WHERE id=$2",[Date.now(),slotId]);
      await client.query("UPDATE private_tutor_group_bookings SET status='cancelled' WHERE slot_id=$1 AND status='confirmed'",[slotId]);
    });
    await Promise.all(members.rows.map(member=>db.query("INSERT INTO notifications(id,user_email,message,type,created_at) VALUES($1,$2,$3,'tutor_group_slot',$4)",[randomBytes(12).toString("hex"),member.student_email,"ألغى المعلم الحصة الجماعية. اختر موعداً آخر.",Date.now()]).catch(()=>{})));
    res.json({ok:true});
  }catch(e){console.error("group slot delete:",e.message);res.status(500).json({ok:false,msg:"تعذر إلغاء الموعد"});}
});

app.post("/api/private-tutor/group-slots/:slotId/bookings",async(req,res)=>{
  try{
    const user=await privateTutorUser(req);
    if(!user||user.banned)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
    const slotId=String(req.params.slotId||""),studentEmail=String(user.email||"").toLowerCase();
    const initial=await db.query(
      `SELECT s.tutor_id,COALESCE(t.free_access,FALSE) AS free_access
       FROM private_tutor_group_slots s
       JOIN private_tutors t ON t.id=s.tutor_id
       WHERE s.id=$1 AND s.status='open' AND t.active=TRUE
         AND COALESCE(t.verification_status,'approved')='approved'
       LIMIT 1`,
      [slotId]
    );
    if(!initial.rows.length)return res.status(404).json({ok:false,msg:"الموعد غير متاح"});
    if(!initial.rows[0].free_access){
      const entitlement=await tutorPaymentPlan(initial.rows[0].tutor_id,studentEmail);
      if(!entitlement.active)return res.status(403).json({ok:false,msg:"فعّل اشتراكك مع المعلم قبل الحجز"});
    }
    const result=await withDbTransaction(async client=>{
      const q=await client.query("SELECT * FROM private_tutor_group_slots WHERE id=$1 AND status='open' FOR UPDATE",[slotId]);
      if(!q.rows.length)throw Object.assign(new Error("unavailable"),{code:"GROUP_SLOT_UNAVAILABLE"});
      const slot=q.rows[0];
      if(!tutorGroupSlotIsFuture(slot.session_date,String(slot.start_time).slice(0,5),5))throw Object.assign(new Error("past"),{code:"GROUP_SLOT_PAST"});
      const existing=await client.query("SELECT id,status FROM private_tutor_group_bookings WHERE slot_id=$1 AND lower(student_email)=lower($2) LIMIT 1",[slotId,studentEmail]);
      if(existing.rows.length&&existing.rows[0].status==="confirmed")throw Object.assign(new Error("already booked"),{code:"GROUP_ALREADY_BOOKED"});
      const count=await client.query("SELECT COUNT(*)::int AS n FROM private_tutor_group_bookings WHERE slot_id=$1 AND status='confirmed'",[slotId]);
      if(Number(count.rows[0]?.n||0)>=Number(slot.capacity))throw Object.assign(new Error("full"),{code:"GROUP_SLOT_FULL"});
      const bookingId=existing.rows[0]?.id||privateTutorId();
      if(existing.rows.length)await client.query("UPDATE private_tutor_group_bookings SET status='confirmed' WHERE id=$1",[bookingId]);
      else await client.query("INSERT INTO private_tutor_group_bookings(id,slot_id,tutor_id,student_email,status,created_at) VALUES($1,$2,$3,$4,'confirmed',$5)",[bookingId,slotId,slot.tutor_id,studentEmail,Date.now()]);
      return {bookingId,slot};
    });
    const tutor=await db.query("SELECT tutor_email,name FROM private_tutors WHERE id=$1 LIMIT 1",[result.slot.tutor_id]);
    if(tutor.rows[0]?.tutor_email)await db.query("INSERT INTO notifications(id,user_email,message,type,created_at) VALUES($1,$2,$3,'tutor_group_booking',$4)",[randomBytes(12).toString("hex"),tutor.rows[0].tutor_email,`حجز طالب مقعداً في حصتك الجماعية بتاريخ ${result.slot.session_date} الساعة ${String(result.slot.start_time).slice(0,5)}.`,Date.now()]).catch(()=>{});
    res.status(201).json({ok:true,booking:{id:result.bookingId,slotId,date:result.slot.session_date,time:String(result.slot.start_time).slice(0,5)}});
  }catch(e){
    if(e.code==="GROUP_SLOT_UNAVAILABLE")return res.status(404).json({ok:false,msg:"الموعد غير متاح"});
    if(e.code==="GROUP_SLOT_PAST")return res.status(409).json({ok:false,msg:"انتهى وقت الحجز"});
    if(e.code==="GROUP_ALREADY_BOOKED")return res.status(409).json({ok:false,msg:"أنت حجزت هذا الموعد مسبقاً"});
    if(e.code==="GROUP_SLOT_FULL")return res.status(409).json({ok:false,msg:"اكتمل عدد الطلاب؛ اختر موعداً آخر"});
    console.error("group booking:",e.message);res.status(500).json({ok:false,msg:"تعذر حجز المقعد"});
  }
});

app.get("/api/private-tutors/:id/group-bookings/mine",async(req,res)=>{
  try{
    const user=await privateTutorUser(req);
    if(!user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
    const q=await db.query(
      `SELECT b.id,b.slot_id,b.status,s.session_date,s.start_time,s.duration_minutes,
              r.id AS room_id,t.name AS tutor_name,t.subject
       FROM private_tutor_group_bookings b
       JOIN private_tutor_group_slots s ON s.id=b.slot_id
       JOIN private_tutors t ON t.id=b.tutor_id
       LEFT JOIN private_tutor_rooms r ON r.group_slot_id=s.id AND r.status IN ('waiting','active')
       WHERE b.tutor_id=$1 AND lower(b.student_email)=lower($2)
       ORDER BY s.session_date DESC,s.start_time DESC LIMIT 50`,
      [String(req.params.id||""),String(user.email||"").toLowerCase()]
    );
    res.json({ok:true,bookings:q.rows.map(x=>({id:x.id,slotId:x.slot_id,status:x.status,date:x.session_date,time:String(x.start_time).slice(0,5),durationMinutes:Number(x.duration_minutes)||60,roomId:x.room_id||"",tutorName:x.tutor_name||"المعلم",subject:x.subject||""}))});
  }catch(e){console.error("student group bookings:",e.message);res.status(500).json({ok:false,bookings:[]});}
});

app.get("/api/private-tutor/group-invitations",async(req,res)=>{
  try{
    const user=await privateTutorUser(req);
    if(!user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
    const q=await db.query(
      `SELECT r.id AS room_id,s.id AS slot_id,s.tutor_id,s.session_date,s.start_time,
              t.name AS tutor_name,t.subject,t.tutor_email
       FROM private_tutor_rooms r
       JOIN private_tutor_group_slots s ON s.id=r.group_slot_id AND s.status='open'
       JOIN private_tutor_group_bookings b ON b.slot_id=s.id AND b.status='confirmed'
       JOIN private_tutors t ON t.id=s.tutor_id AND t.active=TRUE
       WHERE lower(b.student_email)=lower($1) AND r.status IN ('waiting','active')
       ORDER BY r.created_at DESC LIMIT 20`,
      [String(user.email||"").toLowerCase()]
    );
    res.json({ok:true,invitations:q.rows.map(x=>({
      roomId:x.room_id,slotId:x.slot_id,tutorId:x.tutor_id,tutorName:x.tutor_name||"المعلم",
      subject:x.subject||"",requestedDate:x.session_date,requestedTime:String(x.start_time).slice(0,5),
      teacherOnline:[...(tutorRoomParticipants.get(String(x.room_id))||new Map()).values()].some(p=>p.approved&&p.role==="tutor"&&String(p.email||"").toLowerCase()===String(x.tutor_email||"").toLowerCase())
    }))});
  }catch(e){console.error("group invitations:",e.message);res.status(500).json({ok:false,invitations:[]});}
});

app.post("/api/private-tutor/group-slots/:slotId/room",async(req,res)=>{
  try{
    const slotId=String(req.params.slotId||"");
    const q=await db.query("SELECT * FROM private_tutor_group_slots WHERE id=$1 AND status='open' LIMIT 1",[slotId]);
    if(!q.rows.length)return res.status(404).json({ok:false,msg:"الحصة غير موجودة"});
    const slot=q.rows[0],access=await tutorAccess(req,slot.tutor_id);
    if(!access.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
    if(access.role!=="tutor"&&access.role!=="admin")return res.status(403).json({ok:false,msg:"المعلم فقط يبدأ الحصة"});
    const seats=await db.query("SELECT COUNT(*)::int AS n FROM private_tutor_group_bookings WHERE slot_id=$1 AND status='confirmed'",[slotId]);
    if(!Number(seats.rows[0]?.n))return res.status(409).json({ok:false,msg:"لا يوجد طلاب حجزوا هذه الحصة"});
    const result=await withDbTransaction(async client=>{
      await client.query("SELECT id FROM private_tutors WHERE id=$1 FOR UPDATE",[slot.tutor_id]);
      await client.query("SELECT id FROM private_tutor_group_slots WHERE id=$1 FOR UPDATE",[slotId]);
      const existing=await client.query("SELECT * FROM private_tutor_rooms WHERE group_slot_id=$1 AND status IN ('waiting','active') ORDER BY created_at DESC LIMIT 1",[slotId]);
      if(existing.rows.length)return {room:existing.rows[0],created:false};
      const roomId=privateTutorId();
      const room=await client.query(
        `INSERT INTO private_tutor_rooms(id,tutor_id,booking_id,group_slot_id,student_email,tutor_email,status,created_at)
         VALUES($1,$2,NULL,$3,'',$4,'waiting',$5) RETURNING *`,
        [roomId,slot.tutor_id,slotId,slot.tutor_email||"",Date.now()]
      );
      return {room:room.rows[0],created:true};
    });
    if(result.created){
      void (async()=>{
        const members=await db.query("SELECT student_email FROM private_tutor_group_bookings WHERE slot_id=$1 AND status='confirmed'",[slotId]);
        await Promise.all(members.rows.map(member=>db.query(
          `INSERT INTO notifications(id,user_email,message,type,action_url,created_at)
           VALUES($1,$2,$3,'tutor_group_live',$4,$5)`,
          [randomBytes(12).toString("hex"),member.student_email,`بدأ المعلم ${access.tutor.name||"المعلم"} الحصة الجماعية.`, `tutor-group-live:${slotId}:${result.room.id}`,Date.now()]
        ).catch(()=>{})));
      })().catch(error=>console.error("group room invitations:",error.message));
    }
    res.status(result.created?201:200).json({ok:true,room:roomView(result.room)});
  }catch(e){console.error("group room start:",e.message);res.status(500).json({ok:false,msg:"تعذر بدء الحصة الجماعية"});}
});

app.get("/api/private-tutor/student-invitations",async(req,res)=>{
  try{
    const user=await privateTutorUser(req);
    if(!user||user.banned)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
    const q=await db.query(
      `SELECT r.id AS room_id,r.tutor_id,r.booking_id,r.status,r.created_at,
              r.tutor_email,t.name AS tutor_name,t.subject,
              b.requested_date,b.requested_time,b.proposed_date,b.proposed_time
       FROM private_tutor_rooms r
       JOIN private_tutors t ON t.id=r.tutor_id AND t.active=TRUE
       JOIN private_tutor_bookings b ON b.id=r.booking_id AND b.status='confirmed'
       WHERE lower(r.student_email)=lower($1) AND r.status IN ('waiting','active')
       ORDER BY r.created_at DESC LIMIT 20`,
      [String(user.email||"").toLowerCase()]
    );
    const invitations=q.rows.map(row=>{
      const participants=tutorRoomParticipants.get(String(row.room_id))||new Map();
      const teacherOnline=[...participants.values()].some(participant=>
        participant.approved&&participant.role==="tutor"&&
        String(participant.email||"").toLowerCase()===String(row.tutor_email||"").toLowerCase()
      );
      return {
        roomId:row.room_id,tutorId:row.tutor_id,bookingId:row.booking_id,
        tutorName:row.tutor_name||"المعلم",subject:row.subject||"",
        requestedDate:row.proposed_date||row.requested_date||"",
        requestedTime:row.proposed_time||row.requested_time||"",
        teacherWaiting:true,teacherOnline,createdAt:Number(row.created_at)||0
      };
    }).filter(invitation=>invitation&&invitation.teacherOnline);
    res.json({ok:true,invitations});
  }catch(e){console.error("private tutor student invitations:",e.message);res.status(500).json({ok:false,invitations:[]});}
});

app.post("/api/private-tutors/:id/rooms",async(req,res)=>{
  try{
    const a=await tutorAccess(req,String(req.params.id||""));
    if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
    if(!a.role)return res.status(403).json({ok:false,msg:"فعّل اشتراك المعلم أولاً"});
    const student=a.role==="student"?String(a.user.email).toLowerCase():String(req.body?.studentEmail||"").toLowerCase().trim();
    if(!student||!student.includes("@"))return res.status(400).json({ok:false,msg:"studentEmail مطلوب"});
    const booking=req.body?.bookingId?String(req.body.bookingId).slice(0,120):null;
    if(!booking)return res.status(400).json({ok:false,msg:"لا يمكن فتح محاضرة بدون حجز مؤكد"});
    const b=await db.query(
      "SELECT student_email,status FROM private_tutor_bookings WHERE id=$1 AND tutor_id=$2 LIMIT 1",
      [booking,a.tutor.id]
    );
    if(!b.rows.length)return res.status(404).json({ok:false,msg:"الحجز غير موجود"});
    if(b.rows[0].status!=="confirmed")return res.status(403).json({ok:false,msg:"الحجز لم يتم تأكيده بعد"});
    const bookingStudent=String(b.rows[0].student_email||"").toLowerCase();
    if(bookingStudent!==student)return res.status(403).json({ok:false,msg:"الطالب غير مطابق للحجز"});
    if(a.role==="student"){
      const existing=await db.query(
        "SELECT * FROM private_tutor_rooms WHERE booking_id=$1 AND status IN ('waiting','active') ORDER BY created_at DESC LIMIT 1",
        [booking]
      );
      const room=existing.rows[0];
      const participants=room?tutorRoomParticipants.get(String(room.id))||new Map():new Map();
      const tutorOnline=room&&[...participants.values()].some(participant=>
        participant.approved&&participant.role==="tutor"&&
        String(participant.email||"").toLowerCase()===String(room.tutor_email||"").toLowerCase()
      );
      if(!room||!tutorOnline)return res.status(409).json({ok:false,msg:"لا توجد محاضرة مباشرة الآن."});
      return res.json({ok:true,room:roomView(room),eventsUrl:"/api/private-tutor-rooms/"+room.id+"/events"});
    }
    const now=Date.now();
    const result=await withDbTransaction(async client=>{
      const locked=await client.query("SELECT id FROM private_tutor_bookings WHERE id=$1 AND tutor_id=$2 FOR UPDATE",[booking,a.tutor.id]);
      if(!locked.rows.length)return null;
      const existing=await client.query("SELECT * FROM private_tutor_rooms WHERE booking_id=$1 AND status IN ('waiting','active') ORDER BY created_at DESC LIMIT 1",[booking]);
      if(existing.rows.length)return {room:existing.rows[0],created:false};
      const id=privateTutorId();
      const created=await client.query(
        "INSERT INTO private_tutor_rooms (id,tutor_id,booking_id,student_email,tutor_email,status,created_at) VALUES ($1,$2,$3,$4,$5,'waiting',$6) RETURNING *",
        [id,a.tutor.id,booking,student,a.tutor.tutor_email||"",now]
      );
      return {room:created.rows[0],created:true};
    });
    if(!result)return res.status(404).json({ok:false,msg:"الحجز غير موجود"});
    if(a.role==="tutor"||a.role==="admin"){
      void notifyPrivateTutorRoom(result.room,a.tutor,false).catch(error=>console.error("private tutor room notification:",error.message));
    }
    const roomId=result.room.id;
    res.status(result.created?201:200).json({ok:true,room:roomView(result.room),eventsUrl:"/api/private-tutor-rooms/"+roomId+"/events"});
  }catch(e){console.error("room create",e.message);res.status(500).json({ok:false,msg:"تعذر إنشاء الغرفة"});}
});

app.get("/api/private-tutors/:id/manage-bookings",async(req,res)=>{
  try{
    const a=await tutorAccess(req,String(req.params.id||""));
    if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
     if(a.role!=="tutor")return res.status(403).json({ok:false,msg:"هذه الصفحة للمعلم فقط"});
    const q=await db.query(
       `SELECT b.*,u.full_name, r.id AS room_id,t.zoom_url AS tutor_zoom_url
       FROM private_tutor_bookings b
        JOIN private_tutors t ON t.id=b.tutor_id
       LEFT JOIN users u ON lower(u.email)=lower(b.student_email)
       LEFT JOIN private_tutor_rooms r ON r.booking_id=b.id
       WHERE b.tutor_id=$1 AND b.status IN ('pending','confirmed','proposed')
       ORDER BY b.created_at DESC LIMIT 100`,
      [String(req.params.id||"")]
    );
    res.json({ok:true,bookings:q.rows.map(b=>({
      id:b.id,studentEmail:b.student_email,studentName:b.full_name||"طالب",
      requestedDate:b.requested_date||"",requestedTime:b.requested_time||"",
      dayOfWeek:b.day_of_week,timeText:b.time_text,proposedDate:b.proposed_date||"",
      proposedTime:b.proposed_time||"",responseNote:b.response_note||"",
       notes:b.notes||"",status:b.status,roomId:b.room_id||"",
       zoomUrl:b.zoom_url||b.tutor_zoom_url||""
    }))});
  }catch(e){res.status(500).json({ok:false,msg:"تعذر تحميل حجوزات المعلم"});}
});

app.get("/api/private-tutor-rooms/:roomId",async(req,res)=>{try{const a=await roomAccess(req,String(req.params.roomId));if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});if(!a.room)return res.status(404).json({ok:false,msg:"الغرفة غير موجودة"});if(!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});res.json({ok:true,room:roomView(a.room)});}catch(e){res.status(500).json({ok:false,msg:"تعذر تحميل الغرفة"});}});

app.post("/api/private-tutor-rooms/:roomId/join",async(req,res)=>{try{
  const id=String(req.params.roomId),a=await roomAccess(req,id);if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});if(!a.room)return res.status(404).json({ok:false,msg:"الغرفة غير موجودة"});if(!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});
  if(a.room.status==="ended")return res.status(410).json({ok:false,msg:"انتهت المحاضرة"});
  if(a.role==="student"){
    const tutorEmail=String(a.room.tutor_email||a.tutor?.tutor_email||"").toLowerCase();
    const tutorOnline=[...(tutorRoomParticipants.get(id)||new Map()).values()].some(participant=>
      participant.approved&&participant.role==="tutor"&&
      (!tutorEmail||String(participant.email||"").toLowerCase()===tutorEmail)
    );
    if(!tutorOnline)return res.status(409).json({ok:false,msg:"لا توجد محاضرة مباشرة الآن."});
  }
  let scheduledDate="",scheduledTime="";
  if(a.room.booking_id){
    const schedule=await db.query(
      "SELECT COALESCE(NULLIF(proposed_date,''),requested_date,'') AS date,COALESCE(NULLIF(proposed_time,''),requested_time,'') AS time FROM private_tutor_bookings WHERE id=$1 LIMIT 1",
      [a.room.booking_id]
    );
    scheduledDate=String(schedule.rows[0]?.date||"");
    scheduledTime=String(schedule.rows[0]?.time||"").slice(0,5);
  }else if(a.room.group_slot_id){
    const schedule=await db.query(
      "SELECT session_date AS date,start_time AS time FROM private_tutor_group_slots WHERE id=$1 LIMIT 1",
      [a.room.group_slot_id]
    );
    scheduledDate=String(schedule.rows[0]?.date||"");
    scheduledTime=String(schedule.rows[0]?.time||"").slice(0,5);
  }
  if(!tutorRoomParticipants.has(id))tutorRoomParticipants.set(id,new Map());const ps=tutorRoomParticipants.get(id);
  const joinKey=String(req.body?.joinKey||"").slice(0,80);
  const existing=[...ps].find(([,v])=>String(v.email).toLowerCase()===String(a.user.email).toLowerCase());
  if(existing){
    const [existingId,existingParticipant]=existing;
    if(joinKey&&existingParticipant.joinKey===joinKey)return res.json({ok:true,roomId:id,participantId:existingId,role:existingParticipant.role,waiting:!existingParticipant.approved,scheduledDate,scheduledTime,participants:[...ps].map(([participantId,v])=>({participantId,role:v.role,email:v.email,approved:!!v.approved}))});
    return res.status(409).json({ok:false,msg:"أنت داخل المحاضرة من نافذة أخرى"});
  }
   if(a.room.group_slot_id){
     const groupSlot=await db.query("SELECT capacity,status FROM private_tutor_group_slots WHERE id=$1 LIMIT 1",[a.room.group_slot_id]);
     if(!groupSlot.rows.length||groupSlot.rows[0].status!=="open")return res.status(410).json({ok:false,msg:"تم إلغاء الحصة"});
     const studentCount=[...ps.values()].filter(participant=>participant.role==="student").length;
     if(studentCount>=Number(groupSlot.rows[0].capacity||5))return res.status(409).json({ok:false,msg:"اكتمل عدد الطلاب في الحصة"});
   }else if(ps.size>=2)return res.status(409).json({ok:false,msg:"المحاضرة ممتلئة"});
  const p=participantId(),approved=a.role==="tutor"||a.role==="admin";
  ps.set(p,{email:a.user.email,role:a.role,approved,joinKey,joinedAt:Date.now()});
  await db.query("UPDATE private_tutor_rooms SET status='active',started_at=COALESCE(started_at,$1) WHERE id=$2",[Date.now(),id]);
  if(a.role==="tutor"&&!Number(a.room.started_at)){
    notifyPrivateTutorRoom(a.room,a.tutor,true).catch(error=>console.error("private tutor invitation:",error.message));
  }
  emitRoom(id,"participant-joined",{participantId:p,role:a.role,email:a.user.email});
  res.json({ok:true,roomId:id,participantId:p,role:a.role,waiting:!approved,scheduledDate,scheduledTime,participants:[...ps].map(([participantId,v])=>({participantId,role:v.role,email:v.email,approved:!!v.approved}))});
}catch(e){res.status(500).json({ok:false,msg:"تعذر دخول الغرفة"});}});

// اتصال STUN الأساسي يعمل دون إعداد إضافي. للاتصال الموثوق خلف شبكات NAT أضف
// TUTOR_TURN_URLS و TUTOR_TURN_SHARED_SECRET إلى أسرار الخادم (Coturn REST API).
function tutorIceServersFor(user){
  const iceServers=[{urls:"stun:stun.l.google.com:19302"}];
  const urls=String(process.env.TUTOR_TURN_URLS||"").split(",").map(x=>x.trim()).filter(Boolean);
  const secret=String(process.env.TUTOR_TURN_SHARED_SECRET||"");
  if(urls.length&&secret&&user?.email){
    const expires=Math.floor(Date.now()/1000)+3600;
    const username=expires+":"+String(user.email).toLowerCase();
    const credential=createHmac("sha1",secret).update(username).digest("base64");
    iceServers.push({urls,username,credential});
  }
  return iceServers;
}
app.get("/api/private-tutor-rooms/:roomId/ice-servers",async(req,res)=>{try{
  const id=String(req.params.roomId),a=await roomAccess(req,id),p=String(req.query.participantId||"");
  if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
  if(!a.room||!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});
  const participant=tutorRoomParticipants.get(id)?.get(p);
  if(!participant||String(participant.email).toLowerCase()!==String(a.user.email).toLowerCase())return res.status(403).json({ok:false,msg:"المشارك غير صالح"});
  const iceServers=tutorIceServersFor(a.user);
  res.json({ok:true,iceServers,turnAvailable:iceServers.length>1});
}catch(e){res.status(500).json({ok:false,msg:"تعذر إعداد اتصال الصوت والصورة"});}});

app.get("/api/private-tutor-rooms/:roomId/events",async(req,res)=>{try{
  const id=String(req.params.roomId),a=await roomAccess(req,id),p=String(req.query.participantId||"");if(!a.user)return res.status(401).end();if(!a.room)return res.status(404).end();if(!a.role)return res.status(403).end();
  const part=tutorRoomParticipants.get(id)?.get(p);if(!part||part.email!==a.user.email)return res.status(403).end();
  res.writeHead(200,{"Content-Type":"text/event-stream; charset=utf-8","Cache-Control":"no-cache, no-transform","Connection":"keep-alive","X-Accel-Buffering":"no","Access-Control-Allow-Origin":"*"});
  if(!tutorRoomClients.has(id))tutorRoomClients.set(id,new Map());const clients=tutorRoomClients.get(id);clients.set(p,res);sseRoom(res,"connected",{roomId:id,participantId:p,role:a.role,approved:!!part.approved});
  emitRoom(id,"presence",{participants:[...(tutorRoomParticipants.get(id)||[])].map(([participantId,v])=>({participantId,role:v.role,email:v.email,approved:!!v.approved}))});
  const close=()=>{clients.delete(p);tutorRoomParticipants.get(id)?.delete(p);emitRoom(id,"participant-left",{participantId:p});};req.on("close",close);req.on("error",close);
}catch(e){if(!res.headersSent)res.status(500).end();}});

app.post("/api/private-tutor-rooms/:roomId/signal",async(req,res)=>{try{
  const id=String(req.params.roomId),a=await roomAccess(req,id),from=String(req.body?.from||""),to=String(req.body?.to||""),type=String(req.body?.type||"");if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});if(!a.room||!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});
  const p=tutorRoomParticipants.get(id)?.get(from),target=tutorRoomParticipants.get(id)?.get(to);if(!p||p.email!==a.user.email)return res.status(403).json({ok:false,msg:"مشارك غير صالح"});if(!p.approved||target&&!target.approved)return res.status(403).json({ok:false,msg:"لم يتم السماح بالدخول بعد"});if(!["offer","answer","ice-candidate","renegotiate"].includes(type))return res.status(400).json({ok:false,msg:"إشارة غير صالحة"});
  const data={from,to,type,data:req.body?.data||null},clients=tutorRoomClients.get(id)||new Map();if(to&&clients.has(to))sseRoom(clients.get(to),"webrtc-signal",data);else emitRoom(id,"webrtc-signal",data,from);res.json({ok:true});
}catch(e){res.status(500).json({ok:false,msg:"تعذر تمرير الاتصال"});}});

app.post("/api/private-tutor-rooms/:roomId/admit",async(req,res)=>{try{
  const id=String(req.params.roomId),a=await roomAccess(req,id),participant=String(req.body?.participantId||"");
  if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
  if(!a.room||!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});
  if(a.role!=="tutor"&&a.role!=="admin")return res.status(403).json({ok:false,msg:"المعلم فقط يسمح بالدخول"});
  const ps=tutorRoomParticipants.get(id),p=ps?.get(participant);
  if(!p)return res.status(404).json({ok:false,msg:"المشارك غير موجود"});
  p.approved=true;ps.set(participant,p);
  emitRoom(id,"participant-admitted",{participantId:participant,role:p.role});
  emitRoom(id,"presence",{participants:[...ps].map(([participantId,v])=>({participantId,role:v.role,email:v.email,approved:!!v.approved}))});
  res.json({ok:true,participantId:participant});
}catch(e){res.status(500).json({ok:false,msg:"تعذر السماح بالدخول"});}});

app.post("/api/private-tutor-rooms/:roomId/remove-participant",async(req,res)=>{try{
  const id=String(req.params.roomId),a=await roomAccess(req,id),participant=String(req.body?.participantId||"");
  if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
  if(!a.room||!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});
  if(a.role!=="tutor"&&a.role!=="admin")return res.status(403).json({ok:false,msg:"المعلم فقط يدير المشاركين"});
  const ps=tutorRoomParticipants.get(id),p=ps?.get(participant);
  if(!p)return res.status(404).json({ok:false,msg:"المشارك غير موجود"});
  if(p.role!=="student")return res.status(403).json({ok:false,msg:"لا يمكن إزالة المعلم"});
  emitRoom(id,"participant-removed",{participantId:participant});
  const clients=tutorRoomClients.get(id);if(clients?.has(participant)){try{clients.get(participant).end();}catch{}clients.delete(participant);}
  ps.delete(participant);
  emitRoom(id,"participant-left",{participantId:participant});
  emitRoom(id,"presence",{participants:[...ps].map(([participantId,v])=>({participantId,role:v.role,email:v.email,approved:!!v.approved}))});
  res.json({ok:true,participantId:participant});
}catch(e){res.status(500).json({ok:false,msg:"تعذر إزالة المشارك"});}});

app.post("/api/private-tutor-rooms/:roomId/recording-state",async(req,res)=>{try{
  const id=String(req.params.roomId),a=await roomAccess(req,id),action=String(req.body?.action||"");
  if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
  if(!a.room||!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});
  if(!["started","stopped"].includes(action))return res.status(400).json({ok:false,msg:"حالة التسجيل غير صالحة"});
  const member=[...(tutorRoomParticipants.get(id)||new Map()).values()].find(v=>String(v.email).toLowerCase()===String(a.user.email).toLowerCase());
  if(!member||!member.approved||a.room.status==="ended")return res.status(403).json({ok:false,msg:"يجب أن تكون داخل المحاضرة"});
  const event={state:action,role:a.role,at:Date.now()};
  emitRoom(id,"recording-status",event);
  res.json({ok:true,state:action});
}catch(e){res.status(500).json({ok:false,msg:"تعذر تحديث حالة التسجيل"});}});

app.post("/api/private-tutor-rooms/:roomId/messages",async(req,res)=>{try{
  const id=String(req.params.roomId),a=await roomAccess(req,id),text=String(req.body?.message||"").trim().slice(0,4000);if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});if(!a.room||!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});if(!text)return res.status(400).json({ok:false,msg:"الرسالة فارغة"});
  const sender=[...(tutorRoomParticipants.get(id)||new Map()).values()].find(v=>String(v.email).toLowerCase()===String(a.user.email).toLowerCase());if(sender&&!sender.approved)return res.status(403).json({ok:false,msg:"انتظر موافقة المعلم أولاً"});
  const r=await db.query("INSERT INTO private_tutor_messages (id,room_id,sender_email,sender_role,message,created_at) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *",[tutorMsgId(),id,a.user.email,a.role,text,Date.now()]);const x=r.rows[0],msg={id:x.id,roomId:x.room_id,senderEmail:x.sender_email,senderRole:x.sender_role,message:x.message,createdAt:Number(x.created_at)};emitRoom(id,"chat-message",msg);res.status(201).json({ok:true,message:msg});
}catch(e){res.status(500).json({ok:false,msg:"تعذر إرسال الرسالة"});}});
app.get("/api/private-tutor-rooms/:roomId/messages",async(req,res)=>{try{const a=await roomAccess(req,String(req.params.roomId));if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});if(!a.room||!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});const r=await db.query("SELECT * FROM private_tutor_messages WHERE room_id=$1 ORDER BY created_at ASC LIMIT 500",[a.room.id]);res.json({ok:true,messages:r.rows.map(x=>({id:x.id,roomId:x.room_id,senderEmail:x.sender_email,senderRole:x.sender_role,message:x.message,createdAt:Number(x.created_at)}))});}catch(e){res.status(500).json({ok:false,messages:[]});}});

app.post("/api/private-tutor-rooms/:roomId/recordings",async(req,res)=>{try{
  const a=await roomAccess(req,String(req.params.roomId)),url=String(req.body?.recordingUrl||"").trim();if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});if(!a.room||!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});if(a.role==="student"&&![...(tutorRoomParticipants.get(a.room.id)||new Map()).values()].some(v=>v.email===a.user.email&&v.approved))return res.status(403).json({ok:false,msg:"انتظر موافقة المعلم أولاً"});if(!/^https?:\/\//i.test(url))return res.status(400).json({ok:false,msg:"رابط التسجيل غير صالح"});
  const duration=Math.max(0,Math.min(86400,Number(req.body?.durationSec)||0)),size=Math.max(0,Number(req.body?.fileSize)||0),mime=String(req.body?.mimeType||"video/webm").slice(0,100);const r=await db.query("INSERT INTO private_tutor_recordings (id,room_id,uploaded_by,recording_url,duration_sec,mime_type,file_size,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *",[tutorRecId(),a.room.id,a.user.email,url,duration,mime,size,Date.now()]);const rec={id:r.rows[0].id,roomId:a.room.id,recordingUrl:url,durationSec:duration,mimeType:mime,fileSize:size,createdAt:Number(r.rows[0].created_at)};emitRoom(a.room.id,"recording-ready",rec);res.status(201).json({ok:true,recording:rec});
}catch(e){res.status(500).json({ok:false,msg:"تعذر حفظ التسجيل"});}});
app.post("/api/private-tutor-rooms/:roomId/recordings/upload",async(req,res)=>{try{
  const roomId=String(req.params.roomId),a=await roomAccess(req,roomId),raw=String(req.body?.recordingData||"");
  if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
  if(!a.room||!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});
  if(a.role==="student"&&![...(tutorRoomParticipants.get(roomId)||new Map()).values()].some(v=>v.email===a.user.email&&v.approved))return res.status(403).json({ok:false,msg:"انتظر موافقة المعلم أولاً"});
  const match=/^data:(video\/(?:webm|mp4))(?:;[^;]*)*;base64,([\s\S]+)$/i.exec(raw);
  if(!match)return res.status(400).json({ok:false,msg:"ملف التسجيل غير صالح"});
  const buffer=Buffer.from(match[2],"base64");
  if(!buffer.length||buffer.length>68*1024*1024)return res.status(413).json({ok:false,msg:"حجم التسجيل أكبر من الحد الآمن 68MB"});
  const mediaType=String(match[1]||"video/webm").toLowerCase();
  if(!["video/webm","video/mp4"].includes(mediaType))return res.status(415).json({ok:false,msg:"صيغة التسجيل غير مدعومة"});
  const id=tutorRecId(),mime=mediaType;
  const url="/api/private-tutor-rooms/"+roomId+"/recordings/"+id+"/file";
  const r=await db.query(
    "INSERT INTO private_tutor_recordings (id,room_id,uploaded_by,recording_url,duration_sec,mime_type,file_size,file_path,recording_data,created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,'',$8,$9) RETURNING *",
    [id,roomId,a.user.email,url,Math.max(0,Math.min(86400,Number(req.body?.durationSec)||0)),mime,buffer.length,buffer,Date.now()]
  );
  const rec={id:r.rows[0].id,roomId,recordingUrl:url,durationSec:Number(r.rows[0].duration_sec)||0,mimeType:mime,fileSize:buffer.length,createdAt:Number(r.rows[0].created_at)};
  emitRoom(roomId,"recording-ready",rec);res.status(201).json({ok:true,recording:rec});
}catch(e){console.error("recording upload",e.message);res.status(500).json({ok:false,msg:"تعذر رفع التسجيل"});}});
app.get("/api/private-tutor-rooms/:roomId/recordings/:recordingId/file",async(req,res)=>{try{
  const a=await roomAccess(req,String(req.params.roomId));if(!a.user)return res.status(401).end();if(!a.room||!a.role)return res.status(403).end();
  if(a.role==="student"&&![...(tutorRoomParticipants.get(a.room.id)||new Map()).values()].some(v=>v.email===a.user.email&&v.approved))return res.status(403).end();
  const q=await db.query("SELECT file_path,mime_type,recording_data FROM private_tutor_recordings WHERE id=$1 AND room_id=$2 LIMIT 1",[String(req.params.recordingId),a.room.id]);
  if(!q.rows.length)return res.status(404).end();
  res.type(q.rows[0].mime_type||"video/webm");
  res.set("Cache-Control","private, no-store");
  if(q.rows[0].recording_data)return res.send(q.rows[0].recording_data);
  if(!q.rows[0].file_path)return res.status(404).end();
  res.sendFile(q.rows[0].file_path);
}catch(e){res.status(500).end();}});
app.get("/api/private-tutor-rooms/:roomId/recordings",async(req,res)=>{try{const a=await roomAccess(req,String(req.params.roomId));if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});if(!a.room||!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});if(a.role==="student"&&![...(tutorRoomParticipants.get(a.room.id)||new Map()).values()].some(v=>v.email===a.user.email&&v.approved))return res.status(403).json({ok:false,msg:"انتظر موافقة المعلم أولاً"});const r=await db.query("SELECT id,room_id,recording_url,duration_sec,mime_type,file_size,created_at FROM private_tutor_recordings WHERE room_id=$1 ORDER BY created_at DESC",[a.room.id]);res.json({ok:true,recordings:r.rows.map(x=>({id:x.id,roomId:x.room_id,recordingUrl:x.recording_url,durationSec:Number(x.duration_sec)||0,mimeType:x.mime_type,fileSize:Number(x.file_size)||0,createdAt:Number(x.created_at)}))});}catch(e){res.status(500).json({ok:false,recordings:[]});}});

app.post("/api/private-tutor-rooms/:roomId/end",async(req,res)=>{try{
  const a=await roomAccess(req,String(req.params.roomId));
  if(!a.user)return res.status(401).json({ok:false,msg:"سجل الدخول أولاً"});
  if(!a.room||!a.role)return res.status(403).json({ok:false,msg:"غير مصرح"});
  if(a.role!=="tutor"&&a.role!=="admin")return res.status(403).json({ok:false,msg:"المعلم فقط ينهي الدرس"});
  const t=Date.now();
  const r=await db.query("UPDATE private_tutor_rooms SET status='ended',ended_at=$1 WHERE id=$2 RETURNING *",[t,a.room.id]);
  if(a.room.booking_id)await db.query("UPDATE private_tutor_bookings SET status='completed',responded_at=$1 WHERE id=$2 AND status='confirmed'",[t,a.room.booking_id]);
  emitRoom(a.room.id,"room-ended",{roomId:a.room.id,endedAt:t});
  res.json({ok:true,room:roomView(r.rows[0])});
}catch(e){res.status(500).json({ok:false,msg:"تعذر إنهاء الدرس"});}});


// API 404 — طلبات /api غير الموجودة تعيد JSON وليس HTML
app.use("/api", (_req, res) => {
  res.status(404).json({ ok: false, error: "endpoint not found" });
});

// Global error handler — يمنع انهيار السيرفر
app.use((err, _req, res, next) => {
  const req = _req;
  console.error("❌ خطأ غير متوقع:", err?.message || err);
  if (res.headersSent || res.writableEnded) return next(err);
  const isAiRequest = AI_DIAGNOSTIC_PATHS.has(String(req.path || ""));
  if (isAiRequest) {
    const statusCode = Number(err?.status) || 500;
    const detail = sanitizeMonitorText(err?.message || "request_failed", 500);
    aiDiagnostic(req, "request_error", { statusCode, detail });
    return res.status(statusCode).json({
      ok: false,
      error: statusCode === 413 ? "request_body_too_large" : "request_body_invalid",
      detail,
      requestId: req.aiRequestId || null,
      statusCode,
    });
  }
  res.status(500).json({ ok: false, error: "server error" });
});

// SPA fallback — للصفحات الأمامية فقط
app.use((_req, res) => {
  const htmlPath  = path.join(__dirname, "public", "index.html");
  const htmlPath2 = path.join(__dirname, "..", "public", "index.html");
  res.sendFile(htmlPath, (err) => {
    if (!err) return;
    if (res.headersSent || res.writableEnded) return;
    res.sendFile(htmlPath2, (err2) => {
      if (res.headersSent || res.writableEnded) return;
      if (err2) res.status(200).send("<h1>A+ Medical Platform</h1>");
    });
  });
});

// ══════════════════════════════════════════════
// 19. Anti-Sleep — يمنع Render من النوم
// ══════════════════════════════════════════════
function startAntiSleep() {
  const selfUrl = process.env.RENDER_EXTERNAL_URL || process.env.SELF_URL;
  if (!selfUrl || shuttingDown) return;
  antiSleepTimer = setInterval(async () => {
    if (shuttingDown) return;
    try {
      const url = selfUrl.replace(/\/$/, "") + "/ping";
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 10_000);
      await fetch(url, { signal: ctrl.signal });
      clearTimeout(t);
    } catch {}
  }, 4 * 60 * 1000); // كل 4 دقائق
  antiSleepTimer.unref?.();
  console.log("🔄 Anti-sleep مفعّل →", selfUrl);
}

// ══════════════════════════════════════════════
// 20. Cleanup تلقائي — يُنظّف الجلسات القديمة
// ══════════════════════════════════════════════
function startCleanup() {
  if (shuttingDown) return;
  cleanupTimer = setInterval(async () => {
    if (shuttingDown) return;
    try {
      const now = Date.now();
      const cutoff = now - 30 * 24 * 60 * 60 * 1000; // 30 يوم
      await db.query("DELETE FROM sessions WHERE created_at < $1", [cutoff]);
      for (const [key, usage] of aiUsage) {
        if (!usage || now - Number(usage.dayStart || 0) >= 86_400_000) {
          aiUsage.delete(key);
        }
      }
      for (const [token, cached] of sessionCache) {
        if (!cached || now - Number(cached.ts || 0) >= SESSION_CACHE_TTL) {
          sessionCache.delete(token);
        }
      }
    } catch {}
  }, 6 * 60 * 60 * 1000); // كل 6 ساعات
  cleanupTimer.unref?.();
}

// ══════════════════════════════════════════════
// 21. التشغيل
// ══════════════════════════════════════════════
// معالجة أخطاء Express غير المعالجة دون كشف التفاصيل للمستخدم.
app.use((error, req, res, next) => {
  const statusCode = Number(error?.status) || 500;
  const errorNumber = classifySupportError({
    message: error?.message || "",
    statusCode,
  });
  if (res.headersSent) return next(error);
  res.locals.applicationErrorCaptured = true;
  void recordApplicationError({
    req,
    category: supportErrorCategory(errorNumber),
    message: error?.message || "Unhandled server error",
    stack: error?.stack || "",
    source: "server",
    path: req.originalUrl || req.path,
    method: req.method,
    statusCode,
  });
  const clientError = statusCode >= 400 && statusCode < 500;
  return res.status(clientError ? statusCode : 500).json({
    ok: false,
    msg: clientError
      ? "بيانات الطلب غير صالحة. حدّث الصفحة ثم أعد المحاولة."
      : "حدث خطأ غير متوقع في الخادم",
    errorNumber,
  });
});

const PORT = parseInt(process.env.PORT || "3000", 10);

// افتح المنفذ أولاً حتى يستجيب Render للفحص، ثم جهّز قاعدة البيانات
const server = app.listen(PORT, "0.0.0.0", () => {
  console.log(`\n🚀 A+ Medical Server v5.0 يعمل على المنفذ ${PORT}`);
  console.log(`🔴 بث مباشر SSE مفعّل`);
  startAntiSleep();
  startCleanup();
});

// Keep-alive للـ HTTP server
server.keepAliveTimeout = 120_000;
server.headersTimeout   = 125_000;

dbInitPromise = initDB()
  .then(() => {
    dbReady = true;
    console.log(`💎 قاعدة البيانات متصلة`);
  })
  .catch((err) => {
    console.error("❌ فشل تشغيل قاعدة البيانات:", err?.message || err);
    dbInitError = err;
    void recordApplicationError({
      category: "database",
      message: `فشل تهيئة قاعدة البيانات: ${err?.message || "unknown"}`,
      stack: err?.stack || "",
      source: "monitor",
      path: "/api/healthz",
      statusCode: 503,
    });
  })
  .finally(() => startErrorWatchdog());

// إغلاق نظيف وآمن: أوقف المؤقتات والطلبات الجديدة قبل إنهاء اتصال قاعدة البيانات.
function shutdownServer(signal) {
  if (shutdownStarted) return;
  shutdownStarted = true;
  shuttingDown = true;
  console.log(`⏹ إغلاق نظيف (${signal})...`);
  if (watchdogTimer) clearInterval(watchdogTimer);
  if (cleanupTimer) clearInterval(cleanupTimer);
  if (antiSleepTimer) clearInterval(antiSleepTimer);

  const closePool = () => {
    void pool.end().catch((error) => {
      console.error("❌ تعذر إغلاق اتصال قاعدة البيانات:", error?.message || error);
    });
  };
  if (server.listening) server.close(closePool);
  else closePool();
}
process.once("SIGTERM", () => shutdownServer("SIGTERM"));
process.once("SIGINT", () => shutdownServer("SIGINT"));
