/*
 * Shape of GET /api/all as observed live on 2026-10-28 (plus the prototype snapshot).
 *
 * Every field is optional on purpose. The backend contract (REQUIREMENTS §3) is
 * "each source fails independently". A failed source comes back either as
 * `{up:false, reason}` (devices, e.g. tab when adb drops) or as
 * `{status:"unreachable", reason}` (generic collector timeout). A source that has
 * never been seen is just missing. Typing these as required would let a
 * `.toFixed()` on a missing field crash the whole tree on the TV, which is
 * exactly the "white screen" L1 acceptance forbids.
 *
 * I considered runtime schema validation (zod etc.) and rejected it: it's a new
 * dependency, and we don't want to *reject* partial data, we want to render
 * whatever is there.
 * Invalidated if: the backend publishes a versioned schema. Then generate types from it.
 */

export interface Down {
  up?: boolean;
  status?: string;
  reason?: string;
}

export interface Disk { dev?: string; target?: string; size?: string; used?: string; pct?: string }
export interface Gpu {
  temp?: number; util?: number; power?: number;
  vram_used?: number; vram_total?: number; driver?: string;
}
export type NetMap = Record<string, string>;

export interface Omen extends Down {
  temps?: { Tctl?: number; Tccd2?: number; temp1?: number };
  nvme?: { dev?: string; c?: number }[];
  load?: string[];
  ram?: string[]; // [total, used]
  disks?: Disk[];
  gpu?: Gpu;
  net?: NetMap;
  uptime?: string;
}
export interface Nas extends Down {
  uptime?: string; load?: string[]; cpu_temp?: number;
  mem?: string[]; disks?: Disk[]; net?: NetMap;
  volumes?: { name?: string; level?: string; state?: string; fstype?: string; used?: string; cap?: string }[];
  volumes_ts?: string;
}
export interface Alienware extends Down {
  uptime?: string; load?: string[]; gpu?: Gpu; mem?: string[];
  batt?: { cap?: string; status?: string; health?: string };
  net?: NetMap; disks?: Disk[];
  cpu_temp?: number; fan_cpu?: number; fan_gpu?: number; nvme_temp?: number;
  lastseen?: string;
}
/* Codex quota window: once resets_at passes, the collector resets used_percent to 0 (rolling-window inference, §2.4). */
export interface QuotaWindow { used_percent?: number; window_minutes?: number; resets_at?: number }
/* Real GPT (openai-codex) usage (state.db metric, in+out; added 11-06). */
export interface GptUsage {
  tokens_5h?: number; tokens_7d?: number;
  local_5h?: number; local_7d?: number;
  remote_5h?: number; remote_7d?: number;
  last_local?: number; last_remote?: number;
}
export interface Codex extends Down {
  plan?: string; reached?: string | null;
  primary?: QuotaWindow; secondary?: QuotaWindow;
  has_credits?: boolean; snap_ts?: string; age_min?: number;
  gpt_usage?: GptUsage;
}
export interface Printer extends Down {
  ip?: string; cups?: string; state?: string; since?: string; jobs?: number;
}
/* Claude Pro quota (/api/oauth/usage snapshot; stale = collector failure keeps the old value, §2.13). */
export interface Claude extends Down {
  plan?: string; stale?: string; snap_ts?: string; extra_enabled?: boolean;
  five_hour?: QuotaWindow | null; seven_day?: QuotaWindow | null;
  seven_day_sonnet?: QuotaWindow | null; seven_day_opus?: QuotaWindow | null;
}
export interface Hermes extends Down {
  gateway?: { state?: string; restarts?: number; starts_24h?: number | null; pid?: number; since?: string };
  version?: string;
  sessions?: { total?: number; active24h?: number; last_activity?: string };
  model?: string; model_base?: string; fallback?: string[];
}
export interface NInfer extends Down {
  h90?: { status?: string; version?: string } | null;
  h80?: { status?: string; version?: string; model?: string; max_context?: number } | null;
  h124?: { status?: string } | null;
  backend?: string; model?: string; ctx?: string; proc?: string;
  gpu?: Gpu; engine_uptime?: string;
  speed_1m?: { tps?: number | null; req_done?: number; note?: string } | null;
  speed_1h?: { tps?: number | null; req_done?: number; note?: string } | null;
  /* Route-A (8124) speed dual windows (§2.8 dynamic engine card) */
  speed_routea_1m?: { tps?: number | null; req_done?: number; note?: string } | null;
  speed_routea_1h?: { tps?: number | null; req_done?: number; note?: string } | null;
  /* Strata session-window mean speed (§2.8 dynamic engine card, 11-02) */
  speed_strata?: { tps?: number | null; req_done?: number; note?: string; tps_1h?: number | null; req_1h?: number; per_req_1h?: number | null; tps_session?: number | null; busy_s?: number; busy?: boolean; phase?: string | null;
    /* 11-27 KPI expansion (§2.8): derived from the live block (inst = sum of decoding-slot rates = whole-machine live rate; live.tok_s undercounts concurrency, used only as a fallback) */
    inst?: number | null; tok_s?: number | null; running?: number; queued?: number; waiting?: number; admitting?: number;
    slots?: { state?: string | null; tok_s?: number | null }[]; reading_pct?: number | null;
    ctx_used?: number | null; ctx_cap?: number | null; prefill?: number | null;
    reuse_pct?: number | null; spec_pct?: number | null;
    conv?: { parked?: number; slots?: number; evictions?: number; requests_reused?: number; requests?: number } | null } | null;
  /* Current role (§2.9): Q&A/agent / context compression / memory consolidation (hindsight consolidation); null when idle. */
  task?: string | null;
  /* 11-17 the main card supports hindsight consolidation state — decided from hindsight-api logs
     (type=/scope=consolidation markers, 120s window); active = consolidating, pending = queue count. */
  consolidation?: { active?: boolean; marks?: number; stage?: string | null;
                    pending?: number; note?: string } | null;
  /* Launch params (L2 v55): extracted from proc by regex, all optional — flags are never hard-coded; when an engine swaps a flag, the missing key simply doesn't display */
  concurrency?: number | null; ctx_fit?: number | null; ctx_cap?: number | null;
  kv_dtype?: string | null; spec?: string | null;
}
/* Tailscale devices (collect_tailnet parses tailscale status, §2.6, card restored 11-03) */
export interface Qwen359b extends Down {
  url?: string; model?: string;
  /* 11-14 multi-engine coverage (§2.9): the on-duty engine's port (8123 ninfer-27b / 8091 9B llama /
     8125 ccore llama) and engine type ('ninfer'|'llama'), omitted when offline */
  port?: number | null; engine?: string | null;
  service?: { state?: string; restarts?: number; starts_24h?: number | null };
  gpu?: Gpu; engine_uptime?: string;
  speed_1m?: { tps?: number | null; req_done?: number; note?: string } | null;
  speed_1h?: { tps?: number | null; req_done?: number; note?: string } | null;
  /* Current role (§2.9; merged 11-17): engine task (memory/subagent/3D) · TTS status · imggen status */
  task?: string | null;
  /* 11-17 the side card supports the TTS voice LLM (cosyvoice3@8191) and SD1.5 imggen (ComfyUI).
     When all engines are down, engine_down=true; the card turns yellow showing side-service state instead of going fully grey. */
  engine_down?: boolean;
  tts?: { port?: number; health?: string | null; state?: string | null;
          restarts?: number | null; active?: boolean; status?: string } | null;
  sd15?: { up?: boolean; port?: number | null; generating?: boolean; active?: boolean;
           unit?: string | null; last_log?: string | null; status?: string } | null;
  /* 11-17 list of processes occupying the card (nvidia-smi compute-apps, e.g. 'TTS · CosyVoice3 3100 MiB') */
  engines?: string[];
  /* Launch params (L2 v55): parsed via ssh /proc/<pid>/cmdline (this llama.cpp build doesn't return n_ctx from /v1/models) */
  ctx?: number | null; np?: number | null; quant?: string | null; mtp?: boolean; cmd?: string;
  /* 11-27 the project owner §2.9 revision: the primary is chosen by Hermes mode — the daily tier shows the embedding service bge-m3@8310
     (engine='embed', no tok/s rate); only the swarm tier watches MoE@8123. embed is included in both tiers (for the detail panel). */
  mode?: string; embed?: { port?: number; model?: string | null; up?: boolean;
                           dim?: number | null; uptime?: string | null };
}
export interface CronJob {
  name?: string; sched?: string; enabled?: boolean;
  last?: string | null; last_ts?: string | null; next_?: string | null;
}
export interface TodoItem { num?: string; title?: string; status?: string; priority?: string }
export interface Todoist extends Down {
  ok?: boolean; count?: number;
  items?: { content?: string; priority?: number; project?: string; due?: string | null }[];
}

/* List sources are arrays when healthy, but an error object when the collector fails. */
export type ListOr<T> = T[] | Down;

export interface Snapshot {
  demo?: boolean;
  ts?: string;
  omen?: Omen;
  nas?: Nas;
  alienware?: Alienware;
  codex?: Codex;
  printer?: Printer;
  claude?: Claude;
  hermes?: Hermes;
  ninfer?: NInfer;
  qwen35_9b?: Qwen359b;
  cron?: ListOr<CronJob>;
  todo?: ListOr<TodoItem>;
  todoist?: Todoist;
  nas_smart?: unknown;
}

export type CardId =
  | 'omen' | 'alienware' | 'nas' | 'codex' | 'printer' | 'claude'
  | 'hermes' | 'ninfer' | 'qwen35_9b'
  | 'todo' | 'todoist' | 'cron';

export type Dot = 'ok' | 'warn' | 'off';
