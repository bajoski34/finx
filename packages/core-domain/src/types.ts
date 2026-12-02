// ==========================
// User / Customer
// ==========================
export interface User {
  id: string;
  name: string;
  email: string;
  phone?: string;
  createdAt: string; // ISO date
  updatedAt: string; // ISO date
}

// ==========================
// Merchant
// ==========================
export type MerchantStatus = 'active' | 'inactive' | 'suspended';

export interface Merchant {
  id: string;
  name: string;
  email: string;
  phone?: string;
  website?: string;
  currency: string; // Default currency for merchant
  status: MerchantStatus;
  createdAt: string;
  updatedAt: string;
}

// ==========================
// Account
// ==========================
export type AccountType = 'wallet' | 'bank' | 'card' | 'virtual';
export type AccountStatus = 'active' | 'inactive' | 'suspended';

export interface Account {
  id: string;
  ownerId: string; // userId or merchantId
  ownerType: 'user' | 'merchant';
  currency: string;
  balance: number;
  type: AccountType;
  status: AccountStatus;
  createdAt: string;
  updatedAt: string;
}

// ==========================
// Transaction
// ==========================
export type TransactionType =
  | 'credit'
  | 'debit'
  | 'transfer'
  | 'payment'
  | 'refund'
  | 'payout'
  | 'swap';
export type TransactionStatus = 'pending' | 'completed' | 'failed';

export interface Transaction {
  id: string;
  accountId: string;
  type: TransactionType;
  amount: number;
  currency: string;
  status: TransactionStatus;
  description?: string;
  reference: string;
  metadata?: Record<string, any>; // for additional info
  createdAt: string;
  updatedAt: string;
}

// ==========================
// Payment / Payout
// ==========================
export type PaymentMethod = 'card' | 'bank' | 'mobileMoney' | 'crypto';

export interface PaymentRequest {
  payerId: string; // user or merchant
  payerType: 'user' | 'merchant';
  amount: number;
  currency: string;
  method: PaymentMethod;
  description?: string;
  metadata?: Record<string, any>;
}

export interface PaymentResponse {
  success: boolean;
  transactionId?: string;
  error?: string;
}

// ==========================
// Refund
// ==========================
export interface RefundRequest {
  transactionId: string;
  amount?: number; // optional partial refund
  reason?: string;
}

export interface RefundResponse {
  success: boolean;
  refundId?: string;
  error?: string;
}

// ==========================
// Exchange / Swap
// ==========================
export interface ExchangeRate {
  fromCurrency: string;
  toCurrency: string;
  rate: number;
  updatedAt: string;
}

export interface SwapRequest {
  userId: string;
  fromAmount: number;
  fromCurrency: string;
  toCurrency: string;
}

export interface SwapResponse {
  success: boolean;
  fromAmount: number;
  toAmount: number;
  fromCurrency: string;
  toCurrency: string;
  transactionId?: string;
  error?: string;
}

// ==========================
// Payment Provider / Integration
// ==========================
export interface PaymentProvider {
  id: string;
  name: string;
  supportedCurrencies: string[];
  supportedMethods: string[];
  isActive: boolean;
  config: Record<string, any>;
}

// ==========================
// Telemetry / Logging
// ==========================
export interface TelemetryEvent {
  event: string;
  userId?: string;
  merchantId?: string;
  data?: Record<string, any>;
  timestamp: string;
}

// ==========================
// Subscriptions (Recurring Payments)
// ==========================
export interface Subscription {
  id: string;
  subscriberId: string; // user or merchant
  subscriberType: 'user' | 'merchant';
  amount: number;
  currency: string;
  interval: 'daily' | 'weekly' | 'monthly' | 'yearly';
  nextBillingDate: string;
  status: 'active' | 'paused' | 'cancelled';
  createdAt: string;
  updatedAt: string;
}

// ==========================
// Fees
// ==========================
export interface Fee {
  type: 'flat' | 'percentage';
  value: number;
}

export interface VirtualAccountRouting {
  virtualAccountId: string;
  merchantId: string;
  currency: string;
  providerId: string; // preferred provider for this VA
}

// ==========================
// API Response Wrapper
// ==========================
export interface ApiResponse<T = any> {
  success: boolean;
  data?: T;
  error?: string;
}

// ==========================
// Virtual Accounts (Merchant-specific)
// ==========================
export type VirtualAccountStatus = 'active' | 'inactive' | 'closed';

export interface VirtualAccount {
  id: string;
  merchantId: string;
  name: string;
  currency: string;
  accountNumber: string;
  bank: string;
  status: VirtualAccountStatus;
  createdAt: string;
  updatedAt: string;
}

// ==========================
// Multi-Rail Transactions (Optional)
// ==========================
export interface MultiRailTransaction {
  id: string;
  sourceAccountId: string;
  destinationAccountId: string;
  amount: number;
  currency: string;
  rails: string[]; // providers used
  fees?: Fee[];
  status: TransactionStatus;
  metadata?: Record<string, any>;
  fallbackAttempts?: number;
  createdAt: string;
  updatedAt: string;
}

// ==========================
// Rail adapters
// ==========================
export type Rail =
    | 'card'
    | 'bank_transfer'
    | 'open_banking'
    | 'mobile_money'
    | 'wallet'
    | 'stablecoin'
    | 'fx'
    | 'card_issuing';

export type RailCapabilities = {
    rails: Rail[];
    currencies: string[];
    countries: string[];
    features: string[]; // 3DS2, mandate, tokenization, payouts, refunds
};

/** Provider-specific escape hatch. Anything here is passed to the provider as-is. */
export type ProviderOptions = Record<string, any>;

export type ProviderIntentRef = {
    id: string;
    providerId: string;
    status: 'pending'|'completed'|'failed';
    createdAt: string;
    updatedAt: string;
    /** What the payer has to do next, e.g. send a bank transfer to the returned details. */
    nextAction?: {
        type: 'redirect' | 'bank_transfer' | 'crypto_deposit';
        url?: string;
        instructions?: Record<string, any>;
    };
    /** Untouched provider response, for debugging and fields Finx does not model yet. */
    raw?: unknown;
}

export type RefundRef = {
    id: string;
    transactionId: string;
    amount: number;
}

export type PayoutStatus = 'pending' | 'processing' | 'completed' | 'failed' | 'reversed' | 'cancelled';

export type PayoutRef = {
    id: string;
    transactionId: string;
    status?: PayoutStatus;
    raw?: unknown;
}

export type VARef = {
    id: string;
    virtualAccountId: string;
    status: VirtualAccountStatus;
    createdAt: string;
    updatedAt: string;
    currency?: string;
    accountNumber?: string;
    routingNumber?: string;
    sortCode?: string;
    iban?: string;
    bankName?: string;
    raw?: unknown;
}

/**
 * The payout lifecycle every adapter reports in, whatever the provider calls it.
 * `data.reference` must be the reference passed to `createPayout`, so the router and ledger can find the payout.
 * - pending: accepted or in progress; nothing to settle yet
 * - completed: the beneficiary was paid
 * - failed / cancelled: not paid, and the money never left
 * - reversed: paid, then returned (or refunded) to you
 */
export const PAYOUT_EVENTS = {
    pending: 'events.payout.pending',
    completed: 'events.payout.completed',
    failed: 'events.payout.failed',
    cancelled: 'events.payout.cancelled',
    reversed: 'events.payout.reversed',
} as const;
export type PayoutEventType = (typeof PAYOUT_EVENTS)[keyof typeof PAYOUT_EVENTS];

export type CoreEvent = {
    type: string;
    data: any;
    id?: string;
    provider?: string;
    raw?: unknown;
}

export type PaymentIntent = {
    /** Amount in minor units (e.g. kobo, cents, pence). */
    amount: number;
    currency: string;
    description?: string;
    reference?: string;
    customer?: { id?: string; email?: string; name?: string };
    metadata?: Record<string, any>;
    providerOptions?: ProviderOptions;
}

export type Beneficiary = {
    /** Provider-side id of an existing beneficiary / counterparty / external account. */
    id?: string;
    name?: string;
    type?: 'individual' | 'business';
    email?: string;
    country?: string;
    bank?: {
        accountNumber?: string;
        sortCode?: string;
        iban?: string;
        swiftBic?: string;
        routingNumber?: string;
        bankCode?: string;
        bankName?: string;
    };
    wallet?: { address: string; network: string };
}

export type PayoutRequest = {
    /** Amount in minor units. */
    amount: number;
    currency: string;
    /** Your unique reference. Adapters use it as the idempotency key where the provider supports one. */
    reference?: string;
    narration?: string;
    /** Provider account / wallet the money leaves from. */
    sourceAccountId?: string;
    beneficiary?: Beneficiary;
    metadata?: Record<string, any>;
    providerOptions?: ProviderOptions;
}

export type VARequest = {
    name: string;
    currency?: string;
    customerId?: string;
    providerOptions?: ProviderOptions;
}

export type WebhookHeaders = Record<string, string | string[] | undefined>;

export interface RailAdapter {
    key: string; // e.g. "flutterwave", "paystack"
    health(): Promise<{ status: 'up'|'down'; latencyMs: number }>;
    capabilities(): Promise<RailCapabilities>;
    // Collections
    createPaymentIntent(pi: PaymentIntent): Promise<ProviderIntentRef>;
    confirmPaymentIntent(id: string, data?: any): Promise<ProviderIntentRef>;
    refund(paymentId: string, amountMinor?: number): Promise<RefundRef>;
    // Payouts
    createPayout(tx: PayoutRequest): Promise<PayoutRef>;
    getPayout(id: string): Promise<PayoutRef>;
    // Virtual Accounts
    createVA(req: VARequest): Promise<VARef>;
    closeVA(id: string): Promise<void>;
    // Webhooks
    /**
     * @param sigHeader the provider's signature header value
     * @param payload   the raw request body, exactly as received (do not re-serialise parsed JSON)
     * @param headers   all request headers, for providers that sign more than one header
     */
    verifyWebhook(sigHeader: string, payload: string, headers?: WebhookHeaders): boolean;
    mapWebhook(event: any): CoreEvent; // normalise → core event
}
