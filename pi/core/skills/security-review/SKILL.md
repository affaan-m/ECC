---
name: security-review
description: Security review checklist and patterns for adding authentication, handling user input, managing secrets, creating API endpoints, or implementing payment and sensitive features.
metadata:
  origin: ECC
---

# Security Review Skill

This skill ensures all code follows security best practices and identifies potential vulnerabilities.

## When to Activate

- Implementing authentication or authorization
- Handling user input or file uploads
- Creating new API endpoints
- Working with secrets or credentials
- Implementing payment features
- Storing or transmitting sensitive data
- Integrating third-party APIs

## Security Checklist

### 1. Secrets Management

#### FAIL: NEVER Do This
```typescript
const apiKey = "sk-proj-xxxxx"  // Hardcoded secret
const dbPassword = "password123" // In source code
```

#### PASS: ALWAYS Do This
```typescript
const apiKey = process.env.OPENAI_API_KEY
const dbUrl = process.env.DATABASE_URL

// Verify secrets exist
if (!apiKey) {
  throw new Error('OPENAI_API_KEY not configured')
}
```

#### Verification Steps
- [ ] No hardcoded API keys, tokens, or passwords
- [ ] All secrets in environment variables
- [ ] `.env.local` in .gitignore
- [ ] No secrets in git history (if one was committed, rotate it: rewriting history alone does not revoke it)
- [ ] Production secrets in hosting platform (Vercel, Railway)

### 2. Input Validation

#### Always Validate User Input
```typescript
import { z } from 'zod'

// Define validation schema
const CreateUserSchema = z.object({
  email: z.string().email(),
  name: z.string().min(1).max(100),
  age: z.number().int().min(0).max(150)
})

// Validate before processing
export async function createUser(input: unknown) {
  try {
    const validated = CreateUserSchema.parse(input)
    return await db.users.create(validated)
  } catch (error) {
    if (error instanceof z.ZodError) {
      return { success: false, errors: error.issues }
    }
    throw error
  }
}
```

#### File Upload Validation

The browser-reported MIME type (`file.type`) and file name are chosen by the
client and trivially spoofed. Use them only as a UX pre-check; the authoritative
check runs on the server against the file content.

```typescript
// Server side, after receiving the upload
import { fileTypeFromBuffer } from 'file-type'
import sharp from 'sharp'

const MAX_SIZE = 5 * 1024 * 1024 // 5MB
const ALLOWED_MIME = new Set(['image/jpeg', 'image/png', 'image/gif'])

async function validateFileUpload(buf: Buffer): Promise<{ ext: string; data: Buffer }> {
  if (buf.length > MAX_SIZE) {
    throw new Error('File too large (max 5MB)')
  }

  // Detect the real type from the content (magic bytes), not from the client
  const detected = await fileTypeFromBuffer(buf)
  if (!detected || !ALLOWED_MIME.has(detected.mime)) {
    throw new Error('Invalid file type')
  }

  // Magic bytes are only a first filter: a non-image with a valid signature
  // passes. Decode the whole image (sharp throws on invalid data; metadata()
  // reads only the header) and re-encode it, which also drops metadata and
  // trailing bytes. Store the re-encoded buffer, never the original upload.
  // limitInputPixels rejects images whose header declares huge dimensions
  // (pixel flood: a small file that decodes to gigabytes of memory).
  // animated: true keeps every GIF frame (by default only the first is read);
  // the pixel limit then applies to all frames together.
  // autoOrient() applies the EXIF orientation before re-encoding drops the tag.
  const format = detected.mime.slice('image/'.length) as 'jpeg' | 'png' | 'gif'
  const data = await sharp(buf, { limitInputPixels: 4096 * 4096, animated: true })
    .autoOrient()
    .toFormat(format)
    .toBuffer()

  // Store under a server-generated name with this extension;
  // never reuse the client-supplied file name or extension
  return { ext: detected.ext, data }
}
```

Also enforce the size limit at the proxy/framework body limit, so oversized
uploads are rejected before they are buffered. Store uploads outside the web
root (or serve them from a separate domain), and serve them with the
`Content-Type` of the detected type and `X-Content-Type-Options: nosniff`.

#### Verification Steps
- [ ] All user inputs validated with schemas
- [ ] File uploads restricted server-side (size, type detected from content, images decoded and re-encoded)
- [ ] No direct use of user input in queries
- [ ] Whitelist validation (not blacklist)
- [ ] Error messages don't leak sensitive info

### 3. SQL Injection Prevention

#### FAIL: NEVER Concatenate SQL
```typescript
// DANGEROUS - SQL Injection vulnerability
const query = `SELECT * FROM users WHERE email = '${userEmail}'`
await db.query(query)
```

#### PASS: ALWAYS Use Parameterized Queries
```typescript
// Safe - parameterized query
const { data } = await supabase
  .from('users')
  .select('*')
  .eq('email', userEmail)

// Or with raw SQL -- the value goes in the params array, never in the
// string. Use your driver's placeholder syntax (Postgres numbers its
// placeholders, MySQL uses "?").
await db.query(
  'SELECT * FROM users WHERE email = ?',
  [userEmail]
)
```

<!-- Do not write a literal dollar-sign-N placeholder anywhere in this file.
     Invoking this skill with arguments substitutes it away, and the example
     above then renders as concatenated SQL -- the exact anti-pattern this
     section warns against. Use "?" and name the Postgres form in prose. -->

#### Verification Steps
- [ ] All database queries use parameterized queries
- [ ] No string concatenation in SQL
- [ ] ORM/query builder used correctly
- [ ] Supabase queries properly sanitized

### 4. Authentication & Authorization

#### JWT Token Handling
```typescript
// FAIL: WRONG: localStorage (vulnerable to XSS)
localStorage.setItem('token', token)

// PASS: CORRECT: httpOnly cookies
res.setHeader('Set-Cookie',
  `token=${token}; HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=3600`)
```

#### Authorization Checks
```typescript
export async function deleteUser(userId: string, requesterId: string) {
  // ALWAYS verify authorization first
  const requester = await db.users.findUnique({
    where: { id: requesterId }
  })

  if (!requester || requester.role !== 'admin') {
    return NextResponse.json(
      { error: 'Forbidden' },
      { status: 403 }
    )
  }

  // Proceed with deletion
  await db.users.delete({ where: { id: userId } })
}
```

#### Row Level Security (Supabase)
```sql
-- Enable RLS on all tables
ALTER TABLE users ENABLE ROW LEVEL SECURITY;

-- Users can only view their own data
CREATE POLICY "Users view own data"
  ON users FOR SELECT
  USING (auth.uid() = id);

-- Users can only update their own data
CREATE POLICY "Users update own data"
  ON users FOR UPDATE
  USING (auth.uid() = id);

-- RLS limits rows, not columns. Grant updates only on safe profile columns
-- so users cannot change role/is_admin on their own row. Include PUBLIC and
-- inherited grants in the effective-privilege check.
REVOKE UPDATE ON TABLE users FROM PUBLIC, anon, authenticated;
GRANT UPDATE (display_name, avatar_url) ON TABLE users TO authenticated;

-- Keep profile creation on a trusted server path that sets authorization fields.
-- Do not grant INSERT to clients unless its policy enforces the same restriction.
REVOKE INSERT ON TABLE users FROM PUBLIC, anon, authenticated;
```

Prefer keeping roles in a separate table with RLS enabled and no policy for
`anon` or `authenticated`; see Supabase's
[RBAC guide](https://supabase.com/docs/guides/database/postgres/custom-claims-and-role-based-access-control-rbac).

#### Verification Steps
- [ ] Tokens stored in httpOnly cookies (not localStorage)
- [ ] Authorization checks before sensitive operations
- [ ] Row Level Security enabled in Supabase
- [ ] Role-based access control implemented
- [ ] Session management secure

### 5. XSS Prevention

#### Sanitize HTML
```typescript
import DOMPurify from 'isomorphic-dompurify'

// ALWAYS sanitize user-provided HTML
function renderUserContent(html: string) {
  const clean = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: ['b', 'i', 'em', 'strong', 'p'],
    ALLOWED_ATTR: []
  })
  return <div dangerouslySetInnerHTML={{ __html: clean }} />
}
```

#### Content Security Policy

Start strict and loosen only with a documented removal plan. Do not default to
`'unsafe-inline'` or `'unsafe-eval'`; they neutralize much of CSP's protection
and should be treated as temporary compatibility debt.

```typescript
// next.config.js
const securityHeaders = [
  {
    key: 'Content-Security-Policy',
    value: `
      default-src 'self';
      base-uri 'self';
      object-src 'none';
      frame-ancestors 'none';
      script-src 'self';
      style-src 'self';
      img-src 'self' data: https:;
      font-src 'self';
      connect-src 'self' https://api.example.com;
    `.replace(/\s{2,}/g, ' ').trim()
  }
]
```

#### Verification Steps
- [ ] User-provided HTML sanitized
- [ ] CSP headers configured
- [ ] No unvalidated dynamic content rendering
- [ ] React's built-in XSS protection used

### 6. CSRF Protection

#### CSRF Tokens
```typescript
import { csrf } from '@/lib/csrf'           // your app's module (illustrative), not an npm package
import { getSession } from '@/lib/session'  // your app's server-side session lookup

export async function POST(request: Request) {
  const session = await getSession(request)
  const token = request.headers.get('X-CSRF-Token')

  // Check the token against the one bound to this session, not only its format
  if (!session || !csrf.verify(token, session.id)) {
    return NextResponse.json(
      { error: 'Invalid CSRF token' },
      { status: 403 }
    )
  }

  // Process request
}
```

#### SameSite Cookies
```typescript
res.setHeader('Set-Cookie',
  `session=${sessionId}; HttpOnly; Secure; SameSite=Lax; Path=/`)
```

`SameSite=Lax` is the sound default for session cookies. `Strict` also drops the
cookie on top-level navigation from other sites (users arrive logged out from
links in e-mail or other sites, and some SSO return flows break), so use it only
where that is acceptable. `SameSite=None` requires `Secure`. Whatever the
SameSite value, cookie-authenticated state-changing requests need one of the
CSRF defenses below (a sibling subdomain is same-site, so `Lax` does not stop
its requests). SameSite is defense in depth, not a replacement for a CSRF
defense (synchronizer token, signed double-submit cookie bound to the session,
or Fetch Metadata `Sec-Fetch-Site` checks with a fallback
to `Origin`/`Referer` verification for clients that do not send it). A Fetch
Metadata check that rejects only `cross-site` lets sibling subdomains through,
because their requests arrive as `same-site`: accept state-changing requests
only with `same-origin` (and `none` for user-initiated navigations), and
`same-site` only if every sibling subdomain is trusted. An endpoint that must
accept cross-site requests (an embedded or federated flow with `SameSite=None`)
cannot use this Fetch Metadata policy, which would reject its legitimate
requests: protect it with a session-bound token.

#### Verification Steps
- [ ] CSRF protection on state-changing operations (synchronizer token, signed double-submit cookie bound to the session, or Fetch Metadata checks accepting only `Sec-Fetch-Site: same-origin`/`none`, `same-site` only if sibling subdomains are trusted, with an `Origin`/`Referer` fallback that rejects requests sending none of these headers)
- [ ] Session cookies `SameSite=Lax` (or `Strict` where cross-site entry is not needed)
- [ ] No state changes on `GET` requests

### 7. Rate Limiting

#### API Rate Limiting
```typescript
import rateLimit from 'express-rate-limit'

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // 100 requests per window
  message: 'Too many requests'
})

// Apply to routes
app.use('/api/', limiter)
```

#### Expensive Operations
```typescript
// Aggressive rate limiting for searches
const searchLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  max: 10, // 10 requests per minute
  message: 'Too many search requests'
})

app.use('/api/search', searchLimiter)
```

#### Verification Steps
- [ ] Rate limiting on all API endpoints
- [ ] Stricter limits on expensive operations
- [ ] IP-based rate limiting
- [ ] User-based rate limiting (authenticated)

### 8. Sensitive Data Exposure

#### Logging
```typescript
// FAIL: WRONG: Logging sensitive data
console.log('User login:', { email, password })
console.log('Payment:', { cardNumber, cvv })

// PASS: CORRECT: Redact sensitive data
console.log('User login:', { email, userId })
console.log('Payment:', { last4: card.last4, userId })
```

#### Error Messages
```typescript
// FAIL: WRONG: Exposing internal details
catch (error) {
  return NextResponse.json(
    { error: error.message, stack: error.stack },
    { status: 500 }
  )
}

// PASS: CORRECT: Generic error messages
catch (error) {
  console.error('Internal error:', error)
  return NextResponse.json(
    { error: 'An error occurred. Please try again.' },
    { status: 500 }
  )
}
```

#### Verification Steps
- [ ] No passwords, tokens, or secrets in logs
- [ ] Error messages generic for users
- [ ] Detailed errors only in server logs
- [ ] No stack traces exposed to users

### 9. Blockchain Security (Solana)

#### Wallet Verification

`@solana/web3.js` does not export a signature `verify` function, and Solana
public keys are base58 strings, not base64. Verify the Ed25519 signature with a
dedicated library such as `tweetnacl`:

```typescript
import { PublicKey } from '@solana/web3.js'
import nacl from 'tweetnacl'

function verifyWalletOwnership(
  publicKey: string,   // base58 wallet address
  signature: string,   // base64-encoded signature sent by the client
  message: string      // server-issued message with a nonce that is unexpired
                       // and single-use (compare and delete the stored nonce
                       // before accepting the signature)
): boolean {
  try {
    return nacl.sign.detached.verify(
      new TextEncoder().encode(message),
      Buffer.from(signature, 'base64'),
      new PublicKey(publicKey).toBytes()
    )
  } catch {
    return false
  }
}
```

#### Transaction Verification

Verify an incoming payment against the finalized transaction on chain, never
against a recipient or amount reported by the client:

```typescript
import { Connection, PublicKey, SystemProgram } from '@solana/web3.js'

async function verifyIncomingPayment(
  connection: Connection,
  signature: string,           // transaction signature sent by the client
  expectedRecipient: PublicKey,
  expectedLamports: bigint,
  reference: PublicKey         // generated by the server for this order
): Promise<boolean> {
  // Reject replays: each signature may pay for one order only
  if (await isSignatureUsed(signature)) return false

  // Unparsed form: a parsed transfer does not list the instruction's extra
  // accounts, where the reference is. Version 1 also returns legacy and v0.
  const tx = await connection.getTransaction(signature, {
    commitment: 'finalized',
    maxSupportedTransactionVersion: 1,
  })
  if (!tx || !tx.meta || tx.meta.err) return false  // missing, not final, or failed

  const message = tx.transaction.message
  const keys = message.getAccountKeys({
    accountKeysFromLookups: tx.meta.loadedAddresses,  // v0 lookup tables
  })

  // Top-level System Program transfer to the expected recipient that carries
  // the order's reference key among its own accounts (from, to, reference...),
  // so the amount and the reference come from the same instruction.
  // (Alternatively, check the payer, accounts[0], against a wallet already
  // verified for this user.) After this, store the signature under a unique
  // constraint in the same database transaction that marks the order paid, so
  // a concurrent replay fails.
  return message.compiledInstructions.some((ix) => {
    const data = Buffer.from(ix.data)
    const accounts = ix.accountKeyIndexes.map((i) => keys.get(i))
    return (
      keys.get(ix.programIdIndex)?.equals(SystemProgram.programId) === true &&
      data.length === 12 &&
      data.readUInt32LE(0) === 2 &&  // SystemInstruction::Transfer
      data.readBigUInt64LE(4) === expectedLamports &&
      accounts[1]?.equals(expectedRecipient) === true &&
      accounts.slice(2).some((k) => k?.equals(reference) === true)
    )
  })
}
```

`isSignatureUsed` is your own lookup. Generate `reference` when the order is
created (32 random bytes, e.g.
`new PublicKey(crypto.getRandomValues(new Uint8Array(32)))`), store it with the
order, and have the payer's wallet add it as a read-only, non-signer account of the
transfer instruction, as the `reference` field of Solana Pay does. Otherwise a
client can submit someone else's transfer of the same amount for its own order.
This uses the `Connection` API of `@solana/web3.js` 1.x (also present in v3);
decoding v1 transactions (SIMD-0385, active on mainnet) needs 1.99 or later.
With `@solana/kit` the same RPC call is
`rpc.getTransaction(signature, { encoding: 'json', maxSupportedTransactionVersion: 1, ... }).send()`.
For SPL token payments check the token program's `transfer`/`transferChecked`
instruction instead (mint, destination token account, amount).

#### Verification Steps
- [ ] Wallet signatures verified
- [ ] Incoming payments verified on the finalized on-chain transaction (recipient, amount, signature not already used)
- [ ] Payment bound to the order (reference key or verified payer)
- [ ] Outgoing transfers validated server-side (recipient, amount limit, balance)
- [ ] No blind transaction signing

### 10. Dependency Security

#### Regular Updates
```bash
# Check for vulnerabilities
npm audit

# Fix automatically fixable issues
npm audit fix

# Update dependencies
npm update

# Check for outdated packages
npm outdated
```

#### Lock Files
```bash
# ALWAYS commit lock files
git add package-lock.json

# Use in CI/CD for reproducible builds
npm ci  # Instead of npm install
```

#### Verification Steps
- [ ] Dependencies up to date
- [ ] No known vulnerabilities (npm audit clean)
- [ ] Lock files committed
- [ ] Dependabot enabled on GitHub
- [ ] Regular security updates

## Security Testing

### Automated Security Tests
```typescript
// Test authentication
test('requires authentication', async () => {
  const response = await fetch('/api/protected')
  expect(response.status).toBe(401)
})

// Test authorization
test('requires admin role', async () => {
  const response = await fetch('/api/admin', {
    headers: { Authorization: `Bearer ${userToken}` }
  })
  expect(response.status).toBe(403)
})

// Test input validation
test('rejects invalid input', async () => {
  const response = await fetch('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'not-an-email' })
  })
  expect(response.status).toBe(400)
})

// Test rate limiting (against a test instance, never production)
test('enforces rate limits', async () => {
  const requests = Array(101).fill(null).map(() =>
    fetch('/api/endpoint')
  )

  const responses = await Promise.all(requests)
  const tooManyRequests = responses.filter(r => r.status === 429)

  expect(tooManyRequests.length).toBeGreaterThan(0)
})
```

## Pre-Deployment Security Checklist

Before ANY production deployment:

- [ ] **Secrets**: No hardcoded secrets, all in env vars
- [ ] **Input Validation**: All user inputs validated
- [ ] **SQL Injection**: All queries parameterized
- [ ] **XSS**: User content sanitized
- [ ] **CSRF**: Protection enabled
- [ ] **Authentication**: Proper token handling
- [ ] **Authorization**: Role checks in place
- [ ] **Rate Limiting**: Enabled on all endpoints
- [ ] **HTTPS**: Enforced in production
- [ ] **Security Headers**: CSP, X-Frame-Options configured
- [ ] **Error Handling**: No sensitive data in errors
- [ ] **Logging**: No sensitive data logged
- [ ] **Dependencies**: Up to date, no vulnerabilities
- [ ] **Row Level Security**: Enabled in Supabase
- [ ] **CORS**: Properly configured
- [ ] **File Uploads**: Validated server-side (size, type detected from content)
- [ ] **Wallet Signatures**: Verified (if blockchain)

## Resources

- [OWASP Top 10](https://owasp.org/www-project-top-ten/)
- [Next.js Security](https://nextjs.org/docs/security)
- [Supabase Security](https://supabase.com/docs/guides/auth)
- [Web Security Academy](https://portswigger.net/web-security)

---

**Remember**: Security is not optional. One vulnerability can compromise the entire platform. When in doubt, err on the side of caution.
