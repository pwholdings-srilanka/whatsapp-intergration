/** Shapes returned by the backend admin API (backend/src/services/companies.ts). */
export type CompanyStatus = "active" | "disabled";

export interface CompanySummary {
  id: string;
  name: string;
  contactName: string | null;
  contactPhone: string | null;
  status: CompanyStatus;
  createdAt: string;
  lastLoginAt: string | null;
  /** When the first Zoho Books organization was connected (null: none yet). */
  zohoConnectedAt: string | null;
  /** Organizations the admin added, and how many the company has connected. */
  orgCount: number;
  orgsConnected: number;
  waConnectedAt: string | null;
}

export interface CompanyDetail extends CompanySummary {
  notes: string | null;
  /** WhatsApp number as Meta reports it (never the token). */
  waDisplayNumber: string | null;
  passcodeLastRotatedAt: string;
  updatedAt: string;
}

export interface CompanyList {
  items: CompanySummary[];
  total: number;
  page: number;
  pageSize: number;
  counts: { total: number; active: number; disabled: number; fullySetUp: number };
}

export type ListFilter = "all" | "active" | "disabled" | "needs_setup";
export type SortKey = "name" | "created_at" | "last_login_at" | "status";

export type PasscodeChoice = { passcodeMode: "auto" } | { passcodeMode: "manual"; passcode: string };

export const isFullySetUp = (c: Pick<CompanySummary, "zohoConnectedAt" | "waConnectedAt">) =>
  Boolean(c.zohoConnectedAt && c.waConnectedAt);

// ── Zoho Books connection (backend/src/services/zoho.ts) ─────────────────────
export type ZohoDc = "com" | "in" | "eu" | "com.au" | "jp" | "ca" | "sa" | "uk";

/**
 * Admin view of one of a company's Zoho Books organizations (its API details). The Client Secret
 * arrives masked (••••••ab12). `id` is the portal's id; `orgId` is Zoho's Organization ID.
 */
export interface AdminZohoOrg {
  id: string;
  /** Zoho's name once the company connected it, else "Organization <number>". */
  name: string;
  configured: boolean;
  dc: ZohoDc | null;
  clientId: string | null;
  clientSecret: string | null;
  orgId: string | null;
  orgName: string | null;
  connectedAt: string | null;
  needsReconnect: boolean;
  lastSyncedAt: string | null;
  createdAt: string;
}

export interface AdminOrgList {
  orgs: AdminZohoOrg[];
  /** Register this in Zoho API Console as the Authorized Redirect URI (same for every organization). */
  redirectUri: string;
  /** Most organizations a company can have. */
  max: number;
}

/** Another organization of the connected Zoho account that the company hasn't added yet. */
export interface RelatedZohoOrg {
  zohoOrgId: string;
  name: string;
  currencyCode: string | null;
}

/** One of the company's organizations, as the company sees it (chooser and switcher). */
export interface CompanyOrg {
  id: string;
  name: string;
  zohoName: string | null;
  zohoOrgId: string | null;
  configured: boolean;
  connected: boolean;
  needsReconnect: boolean;
  lastSyncedAt: string | null;
}

/** Company view: never includes the Client ID or secret. */
export interface CompanyZohoStatus {
  configured: boolean;
  connected: boolean;
  orgId: string | null;
  orgName: string | null;
  connectedAt: string | null;
  needsReconnect?: boolean;
  /** Connected before the document scopes were asked for: reconnect to enable them. */
  missingDocScopes?: boolean;
}

export const ZOHO_DCS: { value: ZohoDc; label: string; console: string }[] = [
  { value: "com", label: "zoho.com (US / global)", console: "https://api-console.zoho.com" },
  { value: "in", label: "zoho.in (India)", console: "https://api-console.zoho.in" },
  { value: "eu", label: "zoho.eu (Europe)", console: "https://api-console.zoho.eu" },
  { value: "com.au", label: "zoho.com.au (Australia)", console: "https://api-console.zoho.com.au" },
  { value: "jp", label: "zoho.jp (Japan)", console: "https://api-console.zoho.jp" },
  { value: "ca", label: "zohocloud.ca (Canada)", console: "https://api-console.zohocloud.ca" },
  { value: "sa", label: "zoho.sa (Saudi Arabia)", console: "https://api-console.zoho.sa" },
  { value: "uk", label: "zoho.uk (United Kingdom)", console: "https://api-console.zoho.uk" },
];

// ── Company portal (backend/src/routes/app.ts) ───────────────────────────────
/**
 * WhatsApp is linked by scanning a QR code with the company's phone.
 * not_linked → (Connect) → starting → qr → (scan) → connected; a drop → reconnecting / offline.
 */
export type WaState = "not_linked" | "starting" | "qr" | "connected" | "reconnecting" | "offline";

export interface AppStatus {
  company: { id: string; name: string; currency: string };
  /** The Zoho Books organization this tab works in; senderName fills {company_name} in messages. */
  org: { id: string; name: string; zohoOrgId: string | null; senderName: string };
  /** Every organization of the company, for the switcher. */
  orgs: CompanyOrg[];
  whatsapp: { state: WaState; phone: string | null; lastError: string | null };
  /** needsReconnect: Zoho rejected the saved connection during a sync. */
  zoho: { configured: boolean; connected: boolean; needsReconnect: boolean; missingDocScopes: boolean };
  sync: SyncStatus;
  /** Sidebar counts. */
  counts: { unsent: number; sent: number; failed: number };
  /** The document types turned on in Settings → Sync, with counts. */
  documents: DocTypeSummary[];
}

/** never = no sync yet; queued/running = in progress; done/error = how the last one ended. */
export type SyncState = "never" | "queued" | "running" | "done" | "error";

export interface SyncCounts {
  full: boolean;
  fetched: number;
  added: number;
  updated: number;
  removed: number;
  phoneMissing: number;
  phoneInvalid: number;
  requests: number;
}

export interface SyncStatus {
  state: SyncState;
  jobId: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastSyncedAt: string | null;
  lastError: string | null;
  counts: SyncCounts | null;
  auto: boolean;
  needsReconnect: boolean;
}

export interface WhatsAppStatus {
  state: WaState;
  /** PNG data URL while waiting for a scan. */
  qr: string | null;
  qrExpired: boolean;
  phone: string | null;
  profileName: string | null;
  linkedAt: string | null;
  lastError: string | null;
  lastErrorAt: string | null;
}

export interface MessageTemplate {
  id: string;
  name: string;
  body: string;
  isDefault: boolean;
  /** "invoice" or a document type: each type has its own templates. */
  docType: "invoice" | DocType;
  updatedAt: string;
}

export interface ZohoInvoiceTemplate {
  id: string;
  name: string;
  type: string | null;
}

export interface ZohoTemplateChoice {
  templates: ZohoInvoiceTemplate[];
  selectedId: string | null;
  selectedName: string | null;
}

/** Zoho invoice statuses a company can choose to sync. */
export type InvoiceStatusFilter = "sent" | "overdue" | "partially_paid" | "unpaid" | "paid" | "draft";
export interface SyncSettings {
  auto: boolean;
  statuses: InvoiceStatusFilter[];
  defaultCountry: string;
  lastSyncedAt: string | null;
  lastSyncError: string | null;
}

// ── invoices and sending (Phase 7) ──────────────────────────────────────────

export type SendStatus = "unsent" | "queued" | "sending" | "sent" | "delivered" | "read" | "failed";
export type InvoiceView = "unsent" | "sending" | "sent" | "delivered" | "read" | "failed" | "all";
export type InvoiceSort = "number" | "customer" | "due" | "balance" | "status" | "sent";
export type InvoiceFilter = "overdue" | "dueWeek" | "noNumber";

export interface InvoiceRow {
  id: string;
  zohoInvoiceId: string;
  number: string;
  customer: string;
  /** Last 4 digits only, e.g. "••••4567". */
  phone: string | null;
  phoneStatus: "ok" | "missing" | "invalid";
  total: number;
  balance: number;
  currency: string;
  invoiceDate: string | null;
  dueDate: string | null;
  zohoStatus: string | null;
  sendStatus: SendStatus;
  lastError: string | null;
  sentAt: string | null;
  /** When a queued send is planned. */
  sendAt: string | null;
  batchId: string | null;
  removed: boolean;
  updatedAt: string;
}

export interface InvoiceList {
  invoices: InvoiceRow[];
  total: number;
  page: number;
  pageSize: number;
  sort: InvoiceSort;
  dir: "asc" | "desc";
  counts: Record<InvoiceView, number>;
  serverTime: string;
}

export type EventStatus = "queued" | "sent" | "delivered" | "read" | "failed";

export interface InvoiceDetail {
  invoice: InvoiceRow;
  /** Newest first. */
  events: { status: EventStatus; at: string; error: string | null }[];
  /** The invoice in Zoho Books, or null when Zoho isn't connected. */
  zohoUrl: string | null;
}

export interface Dashboard {
  setup: { zohoConnected: boolean; whatsappLinked: boolean; synced: boolean; done: boolean };
  unsent: number;
  unsentOverdue: number;
  unsentDueWeek: number;
  noNumber: number;
  sent: { current: number; previous: number };
  /** 0-1, null when nothing was sent in the period. */
  deliveredRate: { current: number | null; previous: number | null };
  failed: { current: number; previous: number };
  days: { date: string; sent: number; delivered: number; read: number; failed: number }[];
  waiting: InvoiceRow[];
  /** Invoices and other documents; documentId / docType are set for documents. */
  activity: {
    invoiceId: string | null;
    documentId: string | null;
    docType: DocType | null;
    number: string | null;
    customer: string | null;
    status: EventStatus;
    at: string;
    error: string | null;
  }[];
  /** The document types turned on, with unsent counts. */
  documents: DocTypeSummary[];
}

export interface SendOptions {
  undoSeconds: number;
  minGapSeconds: number;
  maxGapSeconds: number;
  dailyLimit: number;
  remainingToday: number;
  whatsapp: WaState;
  zohoConnected: boolean;
  zohoTemplate: { id: string; name: string } | null;
}

export type SkipReason = "not_found" | "removed" | "no_number" | "invalid_number" | "already_queued" | "already_sent" | "daily_limit";

export interface QueueResult {
  batchId: string | null;
  queued: number;
  firstAt: string | null;
  lastAt: string | null;
  undoSeconds: number;
  skipped: { id: string; number: string | null; reason: SkipReason }[];
  remainingToday: number;
  /** Masked (••••4567) when one item was sent to a number typed for that send. */
  to?: string;
}

/** Other Zoho documents (Phase 10). Keep in sync with backend/src/zoho/modules. */
export type DocType = "estimate" | "salesorder" | "purchaseorder" | "customerpayment" | "vendorpayment";

export interface DocumentTypeSettings {
  type: DocType;
  label: string;
  plural: string;
  partyType: "customer" | "vendor";
  statusOptions: { value: string; label: string }[];
  enabled: boolean;
  statuses: string[];
  lastSyncedAt: string | null;
  lastError: string | null;
  needsReconnect: boolean;
  count: number;
}

export interface DocumentSettings {
  zohoConnected: boolean;
  types: DocumentTypeSettings[];
}

export interface DocTypeSummary {
  type: DocType;
  label: string;
  plural: string;
  partyType: "customer" | "vendor";
  unsent: number;
  noNumber: number;
  failed: number;
}

// ── other documents: screens (Phase 12) ─────────────────────────────────────

export type DocSort = "number" | "party" | "date" | "due" | "amount" | "status" | "sent";
export type DocFilter = "dueWeek" | "noNumber";

export interface DocumentRow {
  id: string;
  docType: DocType;
  zohoId: string;
  number: string;
  reference: string | null;
  party: string;
  partyType: "customer" | "vendor";
  /** Last 4 digits only. */
  phone: string | null;
  phoneStatus: "ok" | "missing" | "invalid";
  total: number;
  currency: string;
  date: string | null;
  /** Valid until / shipment / delivery date; null for payments. */
  dueDate: string | null;
  zohoStatus: string | null;
  paymentMode: string | null;
  sendStatus: SendStatus;
  lastError: string | null;
  sentAt: string | null;
  sendAt: string | null;
  batchId: string | null;
  removed: boolean;
  updatedAt: string;
}

export interface DocumentList {
  documents: DocumentRow[];
  total: number;
  page: number;
  pageSize: number;
  sort: DocSort;
  dir: "asc" | "desc";
  counts: Record<InvoiceView, number>;
  serverTime: string;
}

export interface DocumentDetail {
  document: DocumentRow;
  events: { status: EventStatus; at: string; error: string | null }[];
  zohoUrl: string | null;
}
