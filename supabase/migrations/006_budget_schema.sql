-- The budget lives in our own tables instead of a Google Sheet: months, sections,
-- categories, each month's budgets, the bank's transactions and balances, and the
-- filings that put a transaction (or part of it) into a month and category. Spent
-- and leftover are computed from filings, never stored as formulas.
--
-- Every table carries user_id. RLS is on with no policies and only service_role
-- gets privileges, like the tables before it: the backend is the only client, and
-- because the service role bypasses RLS, every query filters by the caller's user_id.
--
-- Each parent is also unique on (user_id, id), and children reference that pair, so
-- the database itself refuses a row that points at another user's month, category or
-- transaction.

-- Currency the user budgets in (ISO 4217, e.g. DKK). Set during onboarding.
alter table public.users add column if not exists currency text
  check (currency ~ '^[A-Z]{3}$');

-- One row per user per calendar month. carry_in is the previous month's leftover (or
-- the opening amount for the first month). A month's own leftover is computed from
-- its filings and stored only once, as the next month's carry_in.
create table if not exists public.months (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  month date not null check (extract(day from month) = 1),
  carry_in numeric(14, 2) not null default 0,
  status text not null default 'open' check (status in ('open', 'closed')),
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  check ((status = 'closed') = (closed_at is not null)),
  unique (user_id, month),
  unique (user_id, id)
);

-- The five sections, per user. A fixed set for now; kind says which one.
create table if not exists public.sections (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  kind text not null check (kind in ('income', 'expenses', 'bills', 'liabilities', 'savings')),
  position integer not null,
  unique (user_id, kind),
  unique (user_id, id)
);

-- Categories are archived, never deleted, so past months keep their history.
create table if not exists public.categories (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  section_id uuid not null,
  name text not null check (length(btrim(name)) > 0),
  position integer not null,
  archived_at timestamptz,
  created_at timestamptz not null default now(),
  foreign key (user_id, section_id) references public.sections (user_id, id),
  unique (user_id, id)
);

-- Two live categories in one section can't share a name; an archived one frees its name.
create unique index if not exists categories_live_name_key
  on public.categories (user_id, section_id, lower(btrim(name))) where archived_at is null;

-- A month's budget per category. New months copy the last one's as unconfirmed
-- placeholders: they count as budgeted but show as unconfirmed until edited or confirmed.
create table if not exists public.month_budgets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  month_id uuid not null,
  category_id uuid not null,
  amount numeric(14, 2) not null check (amount >= 0),
  confirmed boolean not null default false,
  foreign key (user_id, month_id) references public.months (user_id, id) on delete cascade,
  foreign key (user_id, category_id) references public.categories (user_id, id),
  unique (month_id, category_id)
);

-- One row per booked bank transaction, with our own id: filings point here, never at
-- the bank's entry_reference, which Danske reuses across the lines of a split payment.
create table if not exists public.bank_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  account_id text not null,                 -- stable across re-consents (IBAN or the bank's identification hash), never the consent's account uid
  entry_reference text,
  booking_date date not null,
  purchase_date date,                       -- parsed from "Purchase Date dd.mm.yyyy" when the text has one
  amount numeric(14, 2) not null,           -- signed: money out is negative
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  merchant text,
  raw jsonb not null,                       -- the bank's transaction as sent
  fetched_at timestamptz not null default now(),
  unique (user_id, id)
);

create index if not exists bank_transactions_user_booking_idx
  on public.bank_transactions (user_id, booking_date desc);

-- Booked (ITBD) and available (ITAV) balance per fetch. Booked − available is the
-- money the bank has reserved but not booked yet.
create table if not exists public.bank_balances (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  account_id text not null,                 -- same identifier as bank_transactions.account_id
  booked numeric(14, 2) not null,
  available numeric(14, 2) not null,
  currency text not null check (currency ~ '^[A-Z]{3}$'),
  fetched_at timestamptz not null default now()
);

create index if not exists bank_balances_user_account_idx
  on public.bank_balances (user_id, account_id, fetched_at desc);

-- A transaction filed into a month and category. Several rows for one transaction are
-- a split; the API makes the parts add up to the transaction's amount. Each part has
-- the transaction's sign (money out negative), so a refund filed into an expense
-- category is positive and reduces that category's spent. Removing a bank row that
-- has filings is refused, so a refetch can never silently drop a user's filings.
create table if not exists public.filings (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.users (id) on delete cascade,
  transaction_id uuid not null,
  month_id uuid not null,
  category_id uuid not null,
  amount numeric(14, 2) not null check (amount <> 0),
  created_at timestamptz not null default now(),
  foreign key (user_id, transaction_id) references public.bank_transactions (user_id, id),
  foreign key (user_id, month_id) references public.months (user_id, id),
  foreign key (user_id, category_id) references public.categories (user_id, id)
);

create index if not exists filings_user_transaction_idx on public.filings (user_id, transaction_id);
create index if not exists filings_month_category_idx on public.filings (month_id, category_id);
create index if not exists filings_user_created_idx on public.filings (user_id, created_at desc);

alter table public.months enable row level security;
alter table public.sections enable row level security;
alter table public.categories enable row level security;
alter table public.month_budgets enable row level security;
alter table public.bank_transactions enable row level security;
alter table public.bank_balances enable row level security;
alter table public.filings enable row level security;

grant all privileges on table public.months to service_role;
grant all privileges on table public.sections to service_role;
grant all privileges on table public.categories to service_role;
grant all privileges on table public.month_budgets to service_role;
grant all privileges on table public.bank_transactions to service_role;
grant all privileges on table public.bank_balances to service_role;
grant all privileges on table public.filings to service_role;
