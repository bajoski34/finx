/* JSON schemas for the v1 API. Fastify validates requests with them, and openapi.ts builds the spec from them. */

const ref = /^[A-Za-z0-9_-]{1,64}$/.source;
const currency = { type: 'string', pattern: '^[A-Za-z]{3}$', description: 'ISO 4217 code, e.g. NGN', example: 'NGN' } as const;
const amount = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: 'Minor units (kobo, cents, pence)', example: 400000 } as const;
const minor = { type: 'integer', description: 'Minor units' } as const;
const reference = { type: 'string', pattern: ref, description: 'Your id for this object, unique per organisation. Letters, digits, _ and -.' } as const;

export const Error = {
  $id: 'Error',
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message'],
      properties: { code: { type: 'string', example: 'insufficient_funds' }, message: { type: 'string' } },
    },
  },
} as const;

export const Beneficiary = {
  $id: 'Beneficiary',
  type: 'object',
  additionalProperties: false,
  properties: {
    id: { type: 'string', maxLength: 128, description: 'An existing beneficiary id at the provider' },
    name: { type: 'string', maxLength: 200 },
    type: { type: 'string', enum: ['individual', 'business'] },
    email: { type: 'string', maxLength: 254 },
    country: { type: 'string', pattern: '^[A-Za-z]{2}$' },
    bank: {
      type: 'object',
      additionalProperties: false,
      properties: {
        account_number: { type: 'string', maxLength: 64 },
        sort_code: { type: 'string', maxLength: 16 },
        iban: { type: 'string', maxLength: 64 },
        swift_bic: { type: 'string', maxLength: 16 },
        routing_number: { type: 'string', maxLength: 16 },
        bank_code: { type: 'string', maxLength: 32 },
        bank_name: { type: 'string', maxLength: 200 },
      },
    },
    wallet: {
      type: 'object',
      additionalProperties: false,
      required: ['address', 'network'],
      properties: { address: { type: 'string', maxLength: 128 }, network: { type: 'string', maxLength: 32 } },
    },
  },
} as const;

export const Account = {
  $id: 'Account',
  type: 'object',
  required: ['id', 'currency', 'posted', 'available', 'pending_out'],
  properties: {
    id: { type: 'string' },
    currency: { type: 'string' },
    posted: { ...minor, description: 'Settled balance' },
    available: { ...minor, description: 'What can be paid out now: posted minus money held for payouts in flight' },
    pending_out: { ...minor, description: 'Held for payouts in flight' },
  },
} as const;

export const Quote = {
  $id: 'Quote',
  type: 'object',
  required: ['id', 'amount', 'currency', 'fee', 'debit_amount', 'net_amount', 'expires_at', 'token'],
  properties: {
    id: { type: 'string' },
    amount: minor,
    currency: { type: 'string' },
    fee: { ...minor, description: 'Charged to the account on top of the amount' },
    debit_amount: { ...minor, description: 'Taken from the account in total' },
    net_amount: { ...minor, description: 'Sent to the beneficiary' },
    expires_at: { type: 'string', format: 'date-time' },
    token: { type: 'string', description: 'Pass as `quote` when creating the payout. Signed: it cannot be altered.' },
  },
} as const;

export const Payout = {
  $id: 'Payout',
  type: 'object',
  required: ['reference', 'account_id', 'amount', 'currency', 'fee', 'status', 'created_at', 'updated_at'],
  properties: {
    reference: { type: 'string' },
    account_id: { type: 'string' },
    amount: minor,
    currency: { type: 'string' },
    fee: minor,
    status: {
      type: 'string',
      enum: ['processing', 'declined', 'submitted', 'unknown', 'completed', 'failed', 'not_sent', 'reversed', 'conflict'],
      description:
        'submitted: a provider has it. unknown: a provider may have it; Finx is confirming. not_sent: no provider took it, the money is back in the account. declined: not enough funds; retry with the same reference after funding. conflict: a provider reported success after a confirmed failure, so the beneficiary may have been paid twice; held for review.',
    },
    provider: { type: 'string' },
    reason: { type: 'string' },
    quote_id: { type: 'string' },
    created_at: { type: 'string', format: 'date-time' },
    updated_at: { type: 'string', format: 'date-time' },
    attempts: {
      type: 'array',
      items: {
        type: 'object',
        required: ['provider', 'outcome', 'at'],
        properties: { provider: { type: 'string' }, outcome: { type: 'string' }, at: { type: 'string', format: 'date-time' } },
      },
    },
  },
} as const;

export const Provider = {
  $id: 'Provider',
  type: 'object',
  required: ['provider', 'currencies'],
  properties: { provider: { type: 'string' }, currencies: { type: 'array', items: { type: 'string' } } },
} as const;

export const components = [Error, Beneficiary, Account, Quote, Payout, Provider];

const idempotencyHeader = {
  type: 'object',
  required: ['idempotency-key'],
  properties: { 'idempotency-key': { type: 'string', pattern: '^[A-Za-z0-9_.:-]{8,128}$', description: 'A unique key per request. Retries with the same key and body get the same response.' } },
} as const;

const errors = (...codes: number[]) => Object.fromEntries(codes.map((c) => [c, { $ref: 'Error#' }]));

/** Route definitions: method, url, schema, and the scope the API key needs. */
export const routes = {
  createAccount: {
    method: 'POST',
    url: '/v1/accounts',
    scope: 'accounts:write',
    summary: 'Open an account',
    description: 'Opens a wallet for your customer. Payouts are paid from it and can never take it below zero. Repeating the call with the same id and currency is harmless.',
    schema: {
      headers: idempotencyHeader,
      body: { type: 'object', additionalProperties: false, required: ['id', 'currency'], properties: { id: reference, currency } },
      response: { 201: { $ref: 'Account#' }, ...errors(400, 401, 403, 409) },
    },
  },
  getAccount: {
    method: 'GET',
    url: '/v1/accounts/:id',
    scope: 'accounts:read',
    summary: 'Get an account balance',
    schema: {
      params: { type: 'object', required: ['id'], properties: { id: reference } },
      response: { 200: { $ref: 'Account#' }, ...errors(401, 403, 404) },
    },
  },
  fundAccount: {
    method: 'POST',
    url: '/v1/accounts/:id/fundings',
    scope: 'accounts:fund',
    summary: 'Fund an account',
    description: 'Credits the account, e.g. after a collection settles. Idempotent per reference. Needs the accounts:fund scope, which you should give only to trusted back-office keys.',
    schema: {
      headers: idempotencyHeader,
      params: { type: 'object', required: ['id'], properties: { id: reference } },
      body: { type: 'object', additionalProperties: false, required: ['amount', 'reference'], properties: { amount, reference } },
      response: { 201: { $ref: 'Account#' }, ...errors(400, 401, 403, 404, 409) },
    },
  },
  createQuote: {
    method: 'POST',
    url: '/v1/quotes',
    scope: 'quotes:write',
    summary: 'Price a payout',
    description: 'Returns the fee for a payout and a signed token. Pass the token as `quote` when creating the payout to charge exactly that fee.',
    schema: {
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['amount', 'currency'],
        properties: { amount, currency, rail: { type: 'string', maxLength: 32 }, country: { type: 'string', pattern: '^[A-Za-z]{2}$' } },
      },
      response: { 201: { $ref: 'Quote#' }, ...errors(400, 401, 403, 422, 501) },
    },
  },
  createPayout: {
    method: 'POST',
    url: '/v1/payouts',
    scope: 'payouts:write',
    summary: 'Send a payout',
    description:
      'Holds the amount (and fee) in the account, then sends the payout through the best available provider, failing over only when a provider definitely refused. The reference is unique per organisation: sending it again returns the same payout and never pays twice.',
    schema: {
      headers: idempotencyHeader,
      body: {
        type: 'object',
        additionalProperties: false,
        required: ['reference', 'account_id', 'amount', 'currency', 'beneficiary'],
        properties: {
          reference,
          account_id: reference,
          amount,
          currency,
          beneficiary: { $ref: 'Beneficiary#' },
          narration: { type: 'string', maxLength: 140 },
          quote: { type: 'string', maxLength: 4096, description: 'A token from POST /v1/quotes' },
        },
      },
      response: { 201: { $ref: 'Payout#' }, ...errors(400, 401, 403, 404, 409, 422) },
    },
  },
  getPayout: {
    method: 'GET',
    url: '/v1/payouts/:reference',
    scope: 'payouts:read',
    summary: 'Get a payout',
    schema: {
      params: { type: 'object', required: ['reference'], properties: { reference } },
      response: { 200: { $ref: 'Payout#' }, ...errors(401, 403, 404) },
    },
  },
  listProviders: {
    method: 'GET',
    url: '/v1/providers',
    scope: 'payouts:read',
    summary: 'List payout providers',
    schema: {
      response: { 200: { type: 'object', required: ['data'], properties: { data: { type: 'array', items: { $ref: 'Provider#' } } } }, ...errors(401, 403) },
    },
  },
} as const;
