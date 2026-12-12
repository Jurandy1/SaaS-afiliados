"use strict";

const { Client } = require("pg");

const ENSURE_SQL = `
alter table if exists app_settings add column if not exists tax_rate numeric not null default 0;
alter table if exists app_settings add column if not exists team_name text not null default 'Minha conta';
alter table if exists app_settings add column if not exists team_plan text not null default 'Shopee · Meta';
alter table if exists app_settings add column if not exists meta_base numeric not null default 863959;
alter table if exists app_settings add column if not exists meta_tax_rate numeric default 12;
alter table if exists app_settings add column if not exists meta_dias numeric null;
alter table if exists app_settings add column if not exists meta_bonus_100 numeric null default 1;
alter table if exists app_settings add column if not exists meta_bonus_125 numeric null default 2;
alter table if exists app_settings add column if not exists meta_bonus_150 numeric null default 3;
alter table if exists app_settings add column if not exists meta_bonus_no_lucro boolean not null default false;
alter table if exists app_settings add column if not exists backup_comissao_min numeric not null default 5;
alter table if exists app_settings add column if not exists backup_vendas_min integer not null default 100;
alter table if exists app_settings add column if not exists backup_preco_acima_pct numeric not null default 15;
alter table if exists app_settings add column if not exists backup_preco_abaixo_pct numeric not null default 25;
alter table if exists app_settings add column if not exists backup_preco_alerta_min numeric not null default 0.01;
alter table if exists product_backups add column if not exists campanhas jsonb not null default '[]'::jsonb;
alter table if exists app_settings add column if not exists claude_api_key text not null default '';
alter table if exists app_settings add column if not exists claude_model text not null default 'claude-sonnet-4-20250514';

-- Lojas de afiliado: dados de cada loja por usuário (a Shopee continua em app_credentials).
create table if not exists affiliate_stores (
  user_id uuid not null references auth.users(id) on delete cascade,
  store text not null,
  config jsonb not null default '{}'::jsonb,
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (user_id, store)
);
alter table affiliate_stores enable row level security;

-- Catálogo de ofertas capturado pela extensão (o link de afiliado permanece por usuário).
alter table if exists extension_products add column if not exists caption text not null default '';
alter table if exists extension_products add column if not exists is_achadinho boolean not null default false;
alter table if exists extension_products add column if not exists source text not null default 'extension';
alter table if exists extension_products add column if not exists status text not null default 'active';
alter table if exists extension_products add column if not exists external_key text;
create index if not exists idx_extension_products_catalog
  on extension_products (user_id, status, is_achadinho, created_at desc);
create index if not exists idx_extension_products_external_key
  on extension_products (user_id, external_key);

alter table if exists subid_ops drop constraint if exists subid_ops_canal_check;
alter table if exists subid_ops add constraint subid_ops_canal_check
  check (canal is null or canal in ('meta', 'pinterest', 'organico', 'indefinido'));

alter table if exists subid_ops add column if not exists status_source text;
alter table if exists subid_ops drop constraint if exists subid_ops_status_source_check;
alter table if exists subid_ops add constraint subid_ops_status_source_check
  check (status_source is null or status_source in ('manual', 'meta', 'pinterest'));

-- Validação do SubID pelo cliente: null = não marcado, 'sim' = validado, 'nao' = não validado.
alter table if exists subid_ops add column if not exists validado text;
alter table if exists subid_ops drop constraint if exists subid_ops_validado_check;
alter table if exists subid_ops add constraint subid_ops_validado_check
  check (validado is null or validado in ('sim', 'nao'));

-- Backfill: registros legados com status setado mas sem origem foram edições
-- manuais do usuário (antes do rastreio de origem). Marca como 'manual' para
-- que sync da API Meta/CSV Pin não sobrescreva.
update subid_ops
set status_source = 'manual'
where status is not null and status_source is null;

create table if not exists clique_daily (
  user_id uuid not null,
  data date not null,
  subid text not null,
  cliques integer not null default 0,
  updated_at timestamptz not null default now(),
  primary key (user_id, data, subid)
);
create index if not exists idx_clique_daily_user_data on clique_daily (user_id, data);

create table if not exists push_subscriptions (
  id bigint generated always as identity primary key,
  user_id uuid not null,
  endpoint text not null unique,
  subscription text not null,
  created_at timestamptz default now()
);
create index if not exists idx_push_sub_user on push_subscriptions(user_id);

create table if not exists push_notify_state (
  user_id uuid not null,
  kind text not null default 'comissao-ontem',
  date_key text not null,
  fingerprint text not null,
  notified_at timestamptz not null default now(),
  primary key (user_id, kind, date_key)
);

-- Colunas usadas no snapshot de SubIDs (sem elas o sync apaga a tabela e falha ao gravar)
alter table if exists subid_metrics add column if not exists unpaid integer not null default 0;
alter table if exists subid_metrics add column if not exists cliques_shopee numeric not null default 0;
alter table if exists daily_metrics add column if not exists unpaid integer not null default 0;
alter table if exists meta_ads_daily add column if not exists cliques_link integer not null default 0;

-- Stripe Billing
alter table if exists user_profiles add column if not exists stripe_customer_id text;
alter table if exists user_profiles add column if not exists stripe_subscription_id text;
alter table if exists user_profiles add column if not exists stripe_price_id text;
alter table if exists user_profiles add column if not exists subscription_status text not null default 'none';
alter table if exists user_profiles add column if not exists subscription_current_period_end timestamptz;
create index if not exists idx_user_profiles_stripe_customer on user_profiles (stripe_customer_id);
create index if not exists idx_user_profiles_stripe_subscription on user_profiles (stripe_subscription_id);

-- Cache local de pagamentos Stripe (admin → Pagamentos)
create table if not exists billing_payments (
  id uuid primary key default gen_random_uuid(),
  stripe_id text not null unique,
  kind text not null check (kind in ('checkout','invoice','charge')),
  user_id uuid references auth.users(id) on delete set null,
  email text,
  customer_id text,
  subscription_id text,
  amount_cents integer not null default 0,
  currency text not null default 'brl',
  status text not null default 'unknown',
  paid boolean not null default false,
  description text,
  price_id text,
  occurred_at timestamptz,
  raw jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_billing_payments_occurred on billing_payments (occurred_at desc);
create index if not exists idx_billing_payments_user on billing_payments (user_id);
create index if not exists idx_billing_payments_email on billing_payments (email);
create index if not exists idx_billing_payments_status on billing_payments (status);

-- WhatsApp / WuzAPI
create table if not exists whatsapp_instances (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  wuzapi_user_id text not null unique,
  name text not null,
  token_encrypted text not null,
  token_hash text not null unique,
  phone text,
  jid text,
  status text not null default 'pending'
    check (status in ('pending','pairing','connected','disconnected','logged_out','error')),
  last_error text,
  last_connected_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_whatsapp_instances_user on whatsapp_instances(user_id, created_at desc);
alter table whatsapp_instances drop constraint if exists whatsapp_instances_status_check;
alter table whatsapp_instances add constraint whatsapp_instances_status_check
  check (status in ('pending','pairing','connected','disconnected','logged_out','error'));
alter table whatsapp_instances add column if not exists last_event_at timestamptz;

create table if not exists whatsapp_groups (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  instance_id uuid not null references whatsapp_instances(id) on delete cascade,
  jid text not null,
  name text not null default '',
  participants_count integer not null default 0,
  is_admin boolean not null default false,
  active boolean not null default true,
  metadata jsonb not null default '{}'::jsonb,
  synced_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(instance_id, jid)
);
create index if not exists idx_whatsapp_groups_user on whatsapp_groups(user_id, active, name);

create table if not exists whatsapp_campaigns (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  instance_id uuid not null references whatsapp_instances(id) on delete cascade,
  title text not null,
  message text not null,
  status text not null default 'queued'
    check (status in ('queued','running','completed','partial','failed','cancelled')),
  scheduled_at timestamptz not null default now(),
  total_targets integer not null default 0,
  sent_count integer not null default 0,
  failed_count integer not null default 0,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_whatsapp_campaigns_user on whatsapp_campaigns(user_id, created_at desc);

create table if not exists whatsapp_campaign_targets (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references whatsapp_campaigns(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  group_id uuid references whatsapp_groups(id) on delete set null,
  group_jid text not null,
  group_name text not null default '',
  created_at timestamptz not null default now(),
  unique(campaign_id, group_jid)
);

create table if not exists whatsapp_send_jobs (
  id uuid primary key default gen_random_uuid(),
  campaign_id uuid not null references whatsapp_campaigns(id) on delete cascade,
  target_id uuid not null references whatsapp_campaign_targets(id) on delete cascade,
  user_id uuid not null references auth.users(id) on delete cascade,
  instance_id uuid not null references whatsapp_instances(id) on delete cascade,
  status text not null default 'pending'
    check (status in ('pending','processing','sent','failed','cancelled')),
  attempt_count integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  message_id text,
  last_error text,
  sent_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique(target_id)
);
create index if not exists idx_whatsapp_jobs_due on whatsapp_send_jobs(status, next_attempt_at);
create index if not exists idx_whatsapp_jobs_campaign on whatsapp_send_jobs(campaign_id, status);

create table if not exists whatsapp_webhook_events (
  id uuid primary key default gen_random_uuid(),
  user_id uuid references auth.users(id) on delete cascade,
  instance_id uuid references whatsapp_instances(id) on delete cascade,
  event_type text not null default 'unknown',
  payload jsonb not null default '{}'::jsonb,
  received_at timestamptz not null default now()
);
create index if not exists idx_whatsapp_events_instance on whatsapp_webhook_events(instance_id, received_at desc);
-- Registro central de incidentes da Central de WhatsApp, consultado apenas pela API administrativa.
create table if not exists whatsapp_error_logs (
  id uuid primary key default gen_random_uuid(),
  error_id text not null unique,
  error_code text not null,
  area text not null default 'Central de WhatsApp',
  source text not null default 'whatsapp',
  severity text not null default 'error',
  user_id uuid references auth.users(id) on delete set null,
  message text not null default '',
  context jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists idx_whatsapp_error_logs_recent on whatsapp_error_logs(created_at desc);
create index if not exists idx_whatsapp_error_logs_user on whatsapp_error_logs(user_id, created_at desc);
alter table whatsapp_error_logs enable row level security;
alter table whatsapp_instances enable row level security;
alter table whatsapp_groups enable row level security;
alter table whatsapp_campaigns enable row level security;
alter table whatsapp_campaign_targets enable row level security;
alter table whatsapp_send_jobs enable row level security;
alter table whatsapp_webhook_events enable row level security;
-- WhatsApp: mídia, produto, rascunhos, confirmações e gestão de grupos
alter table whatsapp_campaigns add column if not exists media_type text not null default 'text';
alter table whatsapp_campaigns add column if not exists media_url text;
alter table whatsapp_campaigns add column if not exists media_name text;
alter table whatsapp_campaigns add column if not exists link text;
alter table whatsapp_campaigns add column if not exists product jsonb;
alter table whatsapp_campaigns add column if not exists delivered_count integer not null default 0;
alter table whatsapp_campaigns add column if not exists read_count integer not null default 0;
alter table whatsapp_campaigns add column if not exists draft_group_ids jsonb not null default '[]'::jsonb;
alter table whatsapp_campaigns drop constraint if exists whatsapp_campaigns_status_check;
alter table whatsapp_campaigns add constraint whatsapp_campaigns_status_check
  check (status in ('draft','queued','running','completed','partial','failed','cancelled'));
alter table whatsapp_send_jobs add column if not exists delivered_at timestamptz;
alter table whatsapp_send_jobs add column if not exists read_count integer not null default 0;
create index if not exists idx_whatsapp_jobs_message on whatsapp_send_jobs(instance_id, message_id);
create table if not exists whatsapp_message_reads (
  job_id uuid not null references whatsapp_send_jobs(id) on delete cascade,
  reader text not null,
  read_at timestamptz not null default now(),
  primary key (job_id, reader)
);
alter table whatsapp_groups add column if not exists archived boolean not null default false;
alter table whatsapp_groups add column if not exists description text not null default '';
alter table whatsapp_groups add column if not exists group_created_at timestamptz;
alter table whatsapp_groups add column if not exists last_message_at timestamptz;
create table if not exists whatsapp_templates (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  message text not null default '',
  link text,
  media_type text not null default 'text',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_whatsapp_templates_user on whatsapp_templates(user_id, updated_at desc);
alter table whatsapp_message_reads enable row level security;
alter table whatsapp_templates enable row level security;

-- Respostas automáticas (só conversas individuais) e controle de frequência por contato.
create table if not exists whatsapp_automations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  match_type text not null default 'contains' check (match_type in ('contains','exact','any')),
  keywords text not null default '',
  reply text not null default '',
  active boolean not null default true,
  cooldown_hours integer not null default 24,
  hits integer not null default 0,
  last_hit_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_whatsapp_automations_user on whatsapp_automations(user_id, active);
create table if not exists whatsapp_automation_hits (
  automation_id uuid not null references whatsapp_automations(id) on delete cascade,
  chat text not null,
  last_at timestamptz not null default now(),
  primary key (automation_id, chat)
);
create index if not exists idx_whatsapp_events_user_type on whatsapp_webhook_events(user_id, event_type, received_at desc);
alter table whatsapp_automations enable row level security;
alter table whatsapp_automation_hits enable row level security;

-- O WuzAPI real manda userID (não o token) no webhook: liga ao dono os eventos que ficaram sem usuário.
update whatsapp_webhook_events e
   set user_id = i.user_id, instance_id = i.id
  from whatsapp_instances i
 where e.user_id is null
   and e.payload ? 'userID'
   and e.payload->>'userID' = i.wuzapi_user_id::text;

-- Emissão fiscal NFS-e por usuário. O backend usa a service role; RLS bloqueia
-- acesso direto pelo navegador e todas as consultas também filtram user_id.
create table if not exists fiscal_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  legal_name text not null default '',
  trade_name text not null default '',
  cnpj text not null default '',
  municipal_registration text not null default '',
  municipality_code text not null default '',
  tax_regime text not null default 'Simples Nacional',
  service_code text not null default '',
  nbs_code text not null default '',
  description_template text not null default 'Serviços de divulgação de produtos como afiliado Shopee, referentes a {mes}/{ano}.',
  series text not null default '49999',
  next_dps_number bigint not null default 1,
  iss_withheld boolean not null default false,
  approximate_tax_pct numeric,
  ibscbs_status text not null default 'pending' check (ibscbs_status in ('pending','not_applicable','configured')),
  accountant_confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists fiscal_imports (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  filename text not null,
  digest text not null,
  mapping jsonb not null default '{}'::jsonb,
  row_count integer not null default 0,
  duplicate_rows integer not null default 0,
  draft_count integer not null default 0,
  total_cents bigint not null default 0,
  created_at timestamptz not null default now(),
  unique(user_id, digest)
);
create index if not exists idx_fiscal_imports_user_created on fiscal_imports(user_id, created_at desc);

create table if not exists fiscal_drafts (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  import_id uuid references fiscal_imports(id) on delete cascade,
  recipient jsonb not null default '{}'::jsonb,
  recipient_document text not null default '',
  competence text not null default '',
  amount_cents bigint not null default 0,
  status text not null default 'pending' check (status in ('pending','ready','approved','submitting','homologating','authorized','homologated','rejected','uncertain','cancelled')),
  issues jsonb not null default '[]'::jsonb,
  warnings jsonb not null default '[]'::jsonb,
  source_lines jsonb not null default '[]'::jsonb,
  version integer not null default 1,
  approved_at timestamptz,
  dps_series text,
  dps_number bigint,
  dps_id text,
  signed_xml text,
  response_payload jsonb,
  authorized_xml text,
  access_key text,
  error_message text,
  submitted_at timestamptz,
  authorized_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists idx_fiscal_drafts_user_status on fiscal_drafts(user_id, status, created_at desc);
alter table if exists fiscal_drafts add column if not exists recipient_document text not null default '';
alter table if exists fiscal_drafts add column if not exists recipient_shop_id text not null default '';
-- Uma nota por loja da Shopee: o mesmo CNPJ pode ter várias lojas, cada uma com a sua comissão.
drop index if exists uq_fiscal_recipient_competence;
create unique index if not exists uq_fiscal_recipient_shop_competence on fiscal_drafts(user_id, recipient_document, recipient_shop_id, competence) where recipient_document <> '' and status <> 'cancelled';

alter table fiscal_profiles enable row level security;
alter table fiscal_imports enable row level security;
alter table fiscal_drafts enable row level security;
-- NFS-e v2: regimes, tributos federais, competência, exterior, ambientes,
-- conciliação, cancelamento e auditoria.
alter table if exists fiscal_profiles add column if not exists simple_option smallint not null default 3;
alter table if exists fiscal_profiles add column if not exists simple_assessment_regime smallint not null default 1;
alter table if exists fiscal_profiles add column if not exists special_tax_regime smallint not null default 0;
alter table if exists fiscal_profiles add column if not exists municipal_service_code text not null default '';
alter table if exists fiscal_profiles add column if not exists next_test_dps_number bigint not null default 1;
alter table if exists fiscal_profiles add column if not exists iss_taxation smallint not null default 1;
alter table if exists fiscal_profiles add column if not exists iss_retention smallint not null default 1;
alter table if exists fiscal_profiles add column if not exists iss_rate numeric;
alter table if exists fiscal_profiles add column if not exists totals_mode text not null default 'not_informed';
alter table if exists fiscal_profiles add column if not exists approximate_federal_pct numeric;
alter table if exists fiscal_profiles add column if not exists approximate_state_pct numeric;
alter table if exists fiscal_profiles add column if not exists approximate_municipal_pct numeric;
alter table if exists fiscal_profiles add column if not exists pis_cofins_cst text not null default '';
alter table if exists fiscal_profiles add column if not exists pis_rate numeric;
alter table if exists fiscal_profiles add column if not exists cofins_rate numeric;
alter table if exists fiscal_profiles add column if not exists pis_cofins_retention smallint;
alter table if exists fiscal_profiles add column if not exists irrf_retention_pct numeric;
alter table if exists fiscal_profiles add column if not exists csll_retention_pct numeric;
alter table if exists fiscal_profiles add column if not exists cp_retention_pct numeric;
alter table if exists fiscal_profiles add column if not exists competence_rule text not null default '';
alter table if exists fiscal_profiles add column if not exists foreign_defaults jsonb not null default '{}'::jsonb;
alter table if exists fiscal_profiles add column if not exists municipal_params jsonb;
alter table if exists fiscal_profiles add column if not exists company_address jsonb not null default '{}'::jsonb;
alter table if exists fiscal_profiles add column if not exists municipal_params_checked_at timestamptz;

alter table if exists fiscal_drafts add column if not exists environment text;
alter table if exists fiscal_drafts add column if not exists error_code text;
alter table if exists fiscal_drafts add column if not exists cancel_xml text;
alter table if exists fiscal_drafts add column if not exists cancelled_at timestamptz;
alter table if exists fiscal_drafts add column if not exists email_status text not null default '';
alter table if exists fiscal_drafts add column if not exists email_to text not null default '';
alter table if exists fiscal_drafts add column if not exists email_sent_at timestamptz;
alter table if exists fiscal_drafts add column if not exists email_error text not null default '';
alter table if exists fiscal_drafts add column if not exists download_token text;
alter table if exists fiscal_drafts add column if not exists danfse_path text;
create unique index if not exists uq_fiscal_drafts_download_token on fiscal_drafts(download_token) where download_token is not null;
alter table if exists fiscal_drafts drop constraint if exists fiscal_drafts_status_check;
alter table if exists fiscal_drafts add constraint fiscal_drafts_status_check
  check (status in ('pending','ready','approved','submitting','homologating','authorized','homologated','rejected','uncertain','cancelled'));
alter table if exists fiscal_drafts drop constraint if exists fiscal_drafts_environment_check;
alter table if exists fiscal_drafts add constraint fiscal_drafts_environment_check
  check (environment is null or environment in ('restricted','production'));
-- A numeração de teste (produção restrita) é independente da de produção.
drop index if exists uq_fiscal_dps_number;
create unique index if not exists uq_fiscal_dps_number_env on fiscal_drafts(user_id, coalesce(environment, 'production'), dps_series, dps_number) where dps_number is not null;
create index if not exists idx_fiscal_drafts_user_competence on fiscal_drafts(user_id, competence, status);

create table if not exists fiscal_events (
  id uuid primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  draft_id uuid references fiscal_drafts(id) on delete cascade,
  action text not null,
  details jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists idx_fiscal_events_user_draft on fiscal_events(user_id, draft_id, created_at desc);
alter table fiscal_events enable row level security;

notify pgrst, 'reload schema';

-- Catálogo global (raspador): grupos de WhatsApp que o admin marca como fonte de ofertas.
create table if not exists catalog_sources (
  id uuid primary key default gen_random_uuid(),
  instance_id uuid not null references whatsapp_instances(id) on delete cascade,
  group_jid text not null,
  name text not null default '',
  is_achadinho boolean not null default false,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  unique (instance_id, group_jid)
);
alter table catalog_sources enable row level security;

create table if not exists catalog_scraper_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  active boolean not null default true,
  extractors jsonb not null default '{"title":true,"price":true,"oldPrice":true,"coupon":true,"freeShipping":true,"paymentOption":true,"image":true}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table catalog_scraper_settings enable row level security;

-- Ofertas do catálogo global: sem dono, todo cliente vê; o link de afiliado é gerado na hora para cada um.
create table if not exists catalog_offers (
  id uuid primary key default gen_random_uuid(),
  dedupe_key text not null unique,
  store text not null,
  title text not null default '',
  price numeric not null default 0,
  old_price numeric not null default 0,
  coupon text not null default '',
  free_shipping boolean not null default false,
  image_url text not null default '',
  product_url text not null,
  source_text text not null default '',
  is_achadinho boolean not null default false,
  source_id uuid references catalog_sources(id) on delete set null,
  source_label text not null default '',
  message_id text not null default '',
  status text not null default 'active',
  quality_score numeric not null default 0,
  created_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now()
);
create index if not exists idx_catalog_offers_feed on catalog_offers (status, is_achadinho, last_seen_at desc);
alter table if exists catalog_offers add column if not exists quality_score numeric not null default 0;
update catalog_offers
   set quality_score = least(100, greatest(0,
     case when old_price > price and price > 0 then ((old_price - price) / old_price) * 100 else 0 end
     + case when coupon <> '' then 10 else 0 end
     + case when free_shipping then 6 else 0 end
     + case when image_url <> '' then 4 else 0 end
     + case when price > 0 then 2 else 0 end
   ))
 where quality_score = 0;
create index if not exists idx_catalog_offers_quality on catalog_offers (status, quality_score desc, last_seen_at desc);
alter table catalog_offers enable row level security;

-- Acompanha a tentativa diária de descobrir ofertas Shopee novas para o catálogo.
create table if not exists shopee_offer_collection_runs (
  user_id uuid not null references auth.users(id) on delete cascade,
  run_date date not null,
  status text not null default 'running',
  target_count integer not null default 200,
  raw_count integer not null default 0,
  eligible_count integer not null default 0,
  saved_count integer not null default 0,
  error text not null default '',
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  primary key (user_id, run_date)
);
alter table if exists shopee_offer_collection_runs add column if not exists refreshed_count integer not null default 0;
alter table shopee_offer_collection_runs enable row level security;

-- Feed do Radar/Achadinhos: catálogo global + o que cada usuário salvou pela extensão.
create or replace view catalog_feed with (security_invoker = true) as
  select id, null::uuid as owner_user_id, store, title as name, price, old_price as original_price, coupon,
         ''::text as info, ''::text as cta, image_url, product_url, ''::text as affiliate_url, ''::text as caption,
         is_achadinho, 'whatsapp'::text as source, status, last_seen_at as created_at, last_seen_at as updated_at,
         quality_score
    from catalog_offers
  union all
  select id, user_id, store, name, price, original_price, coupon, info, cta, image_url, product_url, affiliate_url,
         caption, is_achadinho, source, status, created_at, updated_at,
         least(100, greatest(0,
           case when original_price > price and price > 0 then ((original_price - price) / original_price) * 100 else 0 end
           + case when coupon <> '' then 10 else 0 end
           + case when image_url <> '' then 4 else 0 end
           + case when price > 0 then 2 else 0 end
         ))::numeric as quality_score
    from extension_products;
revoke all on catalog_feed from anon, authenticated;
-- Disparo automático: o robô posta as ofertas novas do catálogo nos grupos de cada cliente.
alter table if exists catalog_offers add column if not exists payment_option text not null default '';
create table if not exists auto_post_settings (
  user_id uuid primary key references auth.users(id) on delete cascade,
  enabled boolean not null default false,
  interval_minutes integer not null default 5,
  turn_on text not null default '08:00',
  turn_off text not null default '23:00',
  template text not null default '',
  cursor_at timestamptz,
  last_run_at timestamptz,
  last_error text not null default '',
  updated_at timestamptz not null default now()
);
alter table auto_post_settings enable row level security;
create table if not exists auto_post_groups (
  user_id uuid not null references auth.users(id) on delete cascade,
  group_id uuid not null references whatsapp_groups(id) on delete cascade,
  only_achadinhos boolean not null default false,
  stores text[] not null default '{}',
  active boolean not null default true,
  updated_at timestamptz not null default now(),
  primary key (user_id, group_id)
);
alter table auto_post_groups enable row level security;
create table if not exists auto_post_log (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  offer_id uuid,
  title text not null default '',
  store text not null default '',
  link text not null default '',
  groups_count integer not null default 0,
  campaign_id uuid,
  status text not null default 'sent',
  reason text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists idx_auto_post_log_user on auto_post_log (user_id, created_at desc);
create index if not exists idx_auto_post_log_offer on auto_post_log (user_id, offer_id, created_at desc);
-- Achadinhos da API da Shopee não têm linha no catálogo: guardam o id da Shopee aqui.
alter table if exists auto_post_log add column if not exists external_id text;
alter table auto_post_log enable row level security;

-- Certificado A1 do emissor: PFX e senha guardados criptografados (AES-256-GCM)
-- pelo backend. RLS sem políticas: só a service role lê.
create table if not exists fiscal_certificates (
  user_id uuid primary key references auth.users(id) on delete cascade,
  sealed text not null,
  info jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
alter table fiscal_certificates enable row level security;
-- false quando a Sefin recusou a inscrição municipal na DPS (E0120).
alter table if exists fiscal_profiles add column if not exists im_in_dps boolean not null default true;

notify pgrst, 'reload schema';

`;

function projectRef() {
  return (process.env.SUPABASE_URL || "")
    .replace(/^https?:\/\//, "")
    .replace(/\.supabase\.co.*$/, "")
    .trim();
}

function connectionStrings() {
  const password = process.env.SUPABASE_DB_PASSWORD || "";
  const ref = projectRef();
  const list = [];
  if (process.env.DATABASE_URL) list.push(process.env.DATABASE_URL);
  if (password && ref) {
    list.push(
      `postgresql://postgres.${ref}:${encodeURIComponent(password)}@aws-0-sa-east-1.pooler.supabase.com:6543/postgres`
    );
    list.push(
      `postgresql://postgres:${encodeURIComponent(password)}@db.${ref}.supabase.co:5432/postgres`
    );
  }
  return [...new Set(list)];
}

async function withPg(fn) {
  const strings = connectionStrings();
  if (!strings.length) return null;
  let lastErr = null;
  for (const connectionString of strings) {
    const client = new Client({ connectionString, ssl: { rejectUnauthorized: false } });
    try {
      await client.connect();
      const result = await fn(client);
      await client.end();
      return result === undefined ? true : result;
    } catch (err) {
      lastErr = err;
      try { await client.end(); } catch (_) { /* ignore */ }
    }
  }
  if (lastErr) console.warn("[ensureDb]", lastErr.message);
  return null;
}

let ensured = false;

async function ensureConfigSchema() {
  if (ensured) return true;
  const ok = await withPg(async (client) => {
    await client.query(ENSURE_SQL);
  });
  if (ok) {
    ensured = true;
    console.log("[ensureDb] colunas de configuração aplicadas e schema PostgREST recarregado");
  }
  return Boolean(ok);
}

async function upsertAppSettingsSql(row) {
  const cols = Object.keys(row);
  if (!cols.length) return false;
  const values = cols.map((k) => row[k]);
  const placeholders = cols.map((_, i) => `$${i + 1}`);
  const updates = cols
    .filter((k) => k !== "user_id")
    .map((k) => `${k} = excluded.${k}`);
  const sql = `
    insert into app_settings (${cols.join(", ")})
    values (${placeholders.join(", ")})
    on conflict (user_id) do update set ${updates.join(", ")}
  `;
  const ok = await withPg(async (client) => {
    await client.query(sql, values);
  });
  return Boolean(ok);
}

module.exports = {
  ensureConfigSchema,
  upsertAppSettingsSql,
};
