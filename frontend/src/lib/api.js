import axios from 'axios'
import Cookies from 'js-cookie'
import { API_URL } from './env'
import { DEFAULT_LOCALE, LOCALE_COOKIE, isLocale } from '../i18n/config'

// Create axios instance
const api = axios.create({
  baseURL: API_URL,
  headers: {
    'Content-Type': 'application/json',
  },
  withCredentials: true,
})

const SAFE_METHODS = new Set(['get', 'head', 'options', 'trace'])
// Endpoints whose 401 means "the submitted credentials are wrong", not "the
// access token expired". Refreshing after a failed login would mask the real
// error (invalid_credentials) with a refresh failure.
const AUTH_NO_REFRESH = new Set([
  '/auth/login/',
  '/auth/register/',
  '/auth/verify-email/resend/',
  '/auth/password/forgot/',
  '/auth/password/reset/',
  '/auth/phone/otp/',
  '/auth/phone/login/',
  '/auth/phone/reset/',
  '/auth/social/',
])

function shouldAttemptRefresh(config) {
  if (!config || config.skipAuthRefresh) return false
  const url = config.url || ''
  if (AUTH_NO_REFRESH.has(url)) return false
  if (url.startsWith('/auth/verify-email/')) return false
  return true
}

// One refresh at a time: the backend rotates and blacklists the refresh token,
// so concurrent 401s must share the same rotation.
let refreshPromise = null

function refreshSession() {
  if (!refreshPromise) {
    refreshPromise = (async () => {
      const csrf = await ensureCsrfToken()
      await axios.post(
        `${API_URL}/auth/token/refresh/`,
        {},
        {
          withCredentials: true,
          headers: csrf ? { 'X-CSRFToken': csrf } : {},
        }
      )
    })().finally(() => {
      refreshPromise = null
    })
  }
  return refreshPromise
}

/**
 * Make sure a usable double-submit CSRF token is available and return it.
 *
 * Same-site development can read the `csrftoken` cookie directly. In the
 * deployed split-site setup (Vercel frontend, Render API) that cookie belongs
 * to the API origin, so JavaScript cannot read it; the backend therefore also
 * returns the token in the `/auth/csrf/` (and login) response body, and we
 * keep it in memory for the rest of the tab's lifetime.
 */
let csrfTokenCache = null

function rememberCsrfToken(token) {
  if (typeof token === 'string' && token) csrfTokenCache = token
  return csrfTokenCache
}

/** Forget the cached token (logout, or a test that simulates a fresh tab). */
export function clearCsrfTokenCache() {
  csrfTokenCache = null
}

async function ensureCsrfToken({ force = false } = {}) {
  const cookie = Cookies.get('csrftoken')
  if (cookie) rememberCsrfToken(cookie)
  if (!force && csrfTokenCache) return csrfTokenCache
  try {
    const { data } = await axios.get(`${API_URL}/auth/csrf/`, {
      withCredentials: true,
    })
    rememberCsrfToken(data?.csrfToken)
  } catch {
    // Best effort: anonymous endpoints don't need CSRF anyway. A cookie-
    // authenticated write will fail loudly with 403 if no token was issued.
  }
  return csrfTokenCache || Cookies.get('csrftoken') || null
}

/** POST that accepts either JSON or multipart FormData. */
function postWrite(url, data, config = {}) {
  if (typeof FormData !== 'undefined' && data instanceof FormData) {
    return api.post(url, data, {
      ...config,
      // Let the browser set the multipart boundary.
      headers: {
        ...(config.headers || {}),
        'Content-Type': 'multipart/form-data',
      },
    })
  }
  return api.post(url, data, config)
}

// Request interceptor: attach the CSRF header on unsafe methods. The JWTs
// travel in HttpOnly cookies automatically (withCredentials) — there is no
// token for JavaScript to read or attach.
api.interceptors.request.use(async (config) => {
  // Phase 11: every translated API surface (error envelope, *_label fields,
  // geography names) follows the UI language the same way the frontend does —
  // from the `mh_locale` cookie. LocaleMiddleware on the backend reads this
  // header; without it the API would answer French under an Arabic UI.
  const localeCookie = Cookies.get(LOCALE_COOKIE)
  config.headers['Accept-Language'] = isLocale(localeCookie)
    ? localeCookie
    : DEFAULT_LOCALE

  const method = (config.method || 'get').toLowerCase()
  if (!SAFE_METHODS.has(method)) {
    const token = await ensureCsrfToken()
    if (token) {
      config.headers['X-CSRFToken'] = token
    }
  }
  return config
})

// Response interceptor: on 401, rotate the refresh cookie once and retry.
// The `mh_session` cookie cannot be used as a gate: it belongs to the API
// origin in the deployed split-site setup and is invisible to this origin.
// The profile bootstrap opts out of the redirect (skipAuthRedirect) so an
// anonymous visitor on a public page is not bounced to /login.
api.interceptors.response.use(
  (response) => {
    // Sign-in rotates the CSRF token; the body carries the new value so the
    // cross-site frontend can keep echoing it.
    rememberCsrfToken(response.data?.csrfToken)
    return response
  },
  async (error) => {
    const originalRequest = error.config

    if (
      error.response?.status === 401 &&
      originalRequest &&
      !originalRequest._retry &&
      shouldAttemptRefresh(originalRequest)
    ) {
      originalRequest._retry = true

      try {
        await refreshSession()
        // New access cookie is set — replay the original request.
        return api(originalRequest)
      } catch (refreshError) {
        // Session is dead. A bootstrap probe stays silent; normal protected
        // calls send the user to the login page.
        if (
          !originalRequest.skipAuthRedirect &&
          typeof window !== 'undefined'
        ) {
          window.location.href = '/login'
        }
        return Promise.reject(refreshError)
      }
    }

    return Promise.reject(error)
  }
)

export default api

// API Service functions
export const authAPI = {
  register: (data) => api.post('/auth/register/', data),
  login: (data) => api.post('/auth/login/', data),
  // Blacklists the refresh cookie and clears the HttpOnly pair server side.
  logout: () =>
    api.post('/auth/logout/', {}).then((response) => {
      // The next session bootstraps a fresh CSRF token.
      clearCsrfTokenCache()
      return response
    }),
  // Phase 8: the backend route is /verify-email/<uidb64>/<token>/ — both
  // parts are path segments (the old single-token call 404'd on every link).
  verifyEmail: (uidb64, token) =>
    api.get(`/auth/verify-email/${uidb64}/${token}/`),
  resendVerification: (data) => api.post('/auth/verify-email/resend/', data),
  // Phase 8: password recovery (email link and SMS-code paths).
  forgotPassword: (data) => api.post('/auth/password/forgot/', data),
  resetPassword: (data) => api.post('/auth/password/reset/', data),
  // Phase 8: phone OTP — request a code, sign in with it, reset with it,
  // or bind the number to the signed-in account.
  requestPhoneOtp: (data) => api.post('/auth/phone/otp/', data),
  loginWithPhone: (data) => api.post('/auth/phone/login/', data),
  resetPasswordWithPhone: (data) => api.post('/auth/phone/reset/', data),
  verifyPhone: (data) => api.post('/auth/phone/verify/', data),
  // Phase 8: Google/Facebook sign-in (tokens verified server-side).
  socialLogin: (data) => api.post('/auth/social/', data),
  getProfile: (config = {}) => api.get('/auth/profile/', config),
  updateProfile: (data) => api.put('/auth/profile/', data),
  changePassword: (data) => api.post('/auth/change-password/', data),
}

export const addressesAPI = {
  list: () => api.get('/auth/addresses/'),
  get: (id) => api.get(`/auth/addresses/${id}/`),
  create: (data) => api.post('/auth/addresses/', data),
  update: (id, data) => api.put(`/auth/addresses/${id}/`, data),
  delete: (id) => api.delete(`/auth/addresses/${id}/`),
}

export const storesAPI = {
  list: (params) => api.get('/stores/', { params }),
  get: (slug) => api.get(`/stores/${slug}/`),
  create: (data) => api.post('/stores/seller/create/', data),
  getMyStore: () => api.get('/stores/seller/my-store/'),
  updateMyStore: (data) => api.put('/stores/seller/my-store/', data),
  getStats: () => api.get('/stores/seller/stats/'),
}

export const productsAPI = {
  list: (params) => api.get('/products/', { params }),
  get: (id) => api.get(`/products/${id}/`),
  getById: (id) => api.get(`/products/seller/${id}/`), // For seller to get their own product
  create: (data) => api.post('/products/seller/create/', data),
  update: (id, data) => api.put(`/products/seller/${id}/`, data),
  // Partial update — the wizard's autosave sends only the steps filled so
  // far, which a PUT (full validation) would reject.
  updateListing: (id, data) => api.patch(`/products/seller/${id}/`, data),
  delete: (id) => api.delete(`/products/seller/${id}/`),
  featured: () => api.get('/products/featured/'),
  // Accepts `?status=ACTIVE|DRAFT|…` since Phase 13 (the dashboard's tabs).
  sellerList: (params) => api.get('/products/seller/list/', { params }),
  search: (params) => api.get('/products/search/', { params }),
  // Follow a cursor `next` URL from list()/search() (Phase 15 load-more).
  page: (url) => api.get(url),

  // ---- Phase 13: listings (individuals + stores, one catalogue) ----
  // The wizard's save: creates a DRAFT owned by the caller, store not needed.
  createListing: (data) => api.post('/products/create/', data),
  // The lifecycle state machine — publish / mark_sold / renew / archive /
  // relist / approve / reject / withdraw. `data` may carry
  // `{ allow_duplicate: true }` to confirm past the duplicate warning.
  lifecycle: (id, action, data = {}) =>
    api.post(`/products/${id}/lifecycle/`, { action, ...data }),
  // How many listings the current user may still publish, plus draft cap.
  quota: () => api.get('/products/seller/quota/'),
  similar: (id) => api.get(`/products/${id}/similar/`),
  moreFromSeller: (id) => api.get(`/products/${id}/more-from-seller/`),
  // Phase 16: the phone is never in the public payload. This authenticated,
  // throttled call writes an audit row and returns ready-made deep links.
  revealPhone: (id) => api.post(`/products/${id}/reveal-phone/`, {}),
}

// ==================== CONTACT & CHAT (Phase 16) ====================
export const messagingAPI = {
  // Inbox is capped server-side at 100; `role=buyer|seller` scopes it.
  conversations: (params) => api.get('/messages/conversations/', { params }),
  conversation: (id) => api.get(`/messages/conversations/${id}/`),
  // Idempotent: the same buyer + listing always reuses one thread.
  startConversation: (listingId) =>
    api.post('/messages/conversations/', { listing_id: listingId }),
  // Cursor endpoint: `after` for polling, `before` for older-page backfill.
  messages: (id, params) =>
    api.get(`/messages/conversations/${id}/messages/`, { params }),
  sendMessage: (id, data) =>
    api.post(`/messages/conversations/${id}/messages/`, data),
  markRead: (id) => api.post(`/messages/conversations/${id}/read/`, {}),
  archive: (id, isArchived) =>
    api.patch(`/messages/conversations/${id}/`, { is_archived: isArchived }),
  createOffer: (id, data) =>
    api.post(`/messages/conversations/${id}/offers/`, data),
  offerAction: (offerId, action, data = {}) =>
    api.post(`/messages/offers/${offerId}/${action}/`, data),
  blockUser: (userId) => api.post(`/messages/users/${userId}/block/`, {}),
  unblockUser: (userId) => api.delete(`/messages/users/${userId}/block/`),
  blockList: () => api.get('/messages/blocks/'),
  report: (data) => api.post('/messages/reports/', data),
  unreadCount: () => api.get('/messages/unread-count/'),
}

// ==================== SEARCH & DISCOVERY (Phase 15) ====================
export const searchAPI = {
  // The advanced endpoint: FTS + trigram, facets, sorts, cursor pagination,
  // zero-result recovery. `params` is the *same* object a saved search stores.
  search: (params) => api.get('/search/', { params }),
  // Follow a cursor `next` URL exactly: it already carries every filter and
  // the keyset cursor, so rebuilding params client-side would risk drift.
  page: (url) => api.get(url),
  // Autocomplete fan-in: recent/popular terms, matching products, categories,
  // and a did-you-mean correction in one round trip.
  suggestions: (q) => api.get('/search/suggestions/', { params: { q } }),
  recent: () => api.get('/search/recent/'),
  clearRecent: () => api.delete('/search/recent/'),
  savedList: () => api.get('/search/saved/'),
  saveSearch: (data) => api.post('/search/saved/', data),
  updateSaved: (id, data) => api.patch(`/search/saved/${id}/`, data),
  deleteSaved: (id) => api.delete(`/search/saved/${id}/`),
}

export const feedAPI = {
  // `section=latest|trending`; both are cursor-paginated (`next`).
  products: (params) => api.get('/products/feed/', { params }),
  // Follow the cursor URL the server returned (ordering/filters included).
  page: (url) => api.get(url),
  categories: (params) => api.get('/products/feed/categories/', { params }),
}

// ==================== MEDIA API (Phase 14) ====================
export const mediaAPI = {
  // Multipart upload: the server sniffs the real type, strips EXIF, builds
  // the responsive variants and hashes the image. The browser already
  // compressed it (`lib/imageCompression`), so this is one small request.
  upload: (file, onProgress) => {
    const body = new FormData()
    body.append('file', file)
    return api.post('/media/images/', body, {
      // Let the browser add the multipart boundary.
      headers: { 'Content-Type': 'multipart/form-data' },
      onUploadProgress:
        typeof onProgress === 'function'
          ? (event) => {
              if (!event.total) return
              onProgress(Math.round((event.loaded * 100) / event.total))
            }
          : undefined,
    })
  },
  // How to upload straight to the bucket (`mode: "s3"`) or through the API
  // (`mode: "direct"`, the local-storage default).
  presign: (data) => api.post('/media/images/presign/', data),
  // Process an object that went directly to the bucket.
  importObject: (data) => api.post('/media/images/import/', data),
  // Owner-only; refused with `image_in_use` while a listing uses it.
  remove: (id) => api.delete(`/media/images/${id}/`),
}

// ==================== TRUST & SAFETY (Phase 17) ====================
export const trustAPI = {
  // Public safety-centre copy, localised by the same Accept-Language the
  // interceptor already sends.
  safetyCenter: () => api.get('/trust/safety-center/'),
  // Derived from approved verification rows, never a mutable user flag.
  reputation: (userId) => api.get(`/trust/sellers/${userId}/reputation/`),
  // Seller-facing verification: submit an ID / commercial register and read
  // the current status (PENDING / APPROVED / REJECTED + reason). Identity
  // documents are sent as multipart to the private storage endpoint; they
  // never pass through the public listing-media bucket.
  myVerifications: () => api.get('/trust/verification/'),
  submitIdentity: (data) => postWrite('/trust/verification/', data),
  submitStore: (data) => postWrite('/trust/store-verification/', data),
  // Appeals: a rejected listing, a hidden review or a suspended account.
  appeals: () => api.get('/trust/appeals/'),
  createAppeal: (data) => api.post('/trust/appeals/', data),

  // ---- Staff moderation queue (403 for everyone else) ----
  admin: {
    overview: () => api.get('/trust/admin/overview/'),
    verifications: (params) =>
      api.get('/trust/admin/verifications/', { params }),
    verificationAction: (id, data) =>
      api.post(`/trust/admin/verifications/${id}/action/`, data),
    reports: (params) => api.get('/trust/admin/reports/', { params }),
    reportAction: (id, data) =>
      api.post(`/trust/admin/reports/${id}/action/`, data),
    appeals: (params) => api.get('/trust/admin/appeals/', { params }),
    appealAction: (id, data) =>
      api.post(`/trust/admin/appeals/${id}/action/`, data),
    blocklist: (params) => api.get('/trust/admin/blocklist/', { params }),
    addBlocklist: (data) => api.post('/trust/admin/blocklist/', data),
    removeBlocklist: (id) => api.delete(`/trust/admin/blocklist/${id}/`),
    massAction: (data) => api.post('/trust/admin/mass-action/', data),
    audit: () => api.get('/trust/admin/audit/'),
    banEvasion: (params) => api.get('/trust/admin/ban-evasion/', { params }),
  },
}

export const ordersAPI = {
  list: () => api.get('/orders/'),
  get: (id) => api.get(`/orders/${id}/`),
  checkout: (data) => api.post('/orders/checkout/', data),
  sellerList: () => api.get('/orders/seller/list/'),
  updateStatus: (orderId, data) =>
    api.put(`/orders/seller/${orderId}/update-status/`, data),
}

export const cartAPI = {
  get: () => api.get('/orders/cart/'),
  add: (data) => api.post('/orders/cart/add/', data),
  update: (itemId, data) => api.put(`/orders/cart/items/${itemId}/`, data),
  remove: (itemId) => api.delete(`/orders/cart/items/${itemId}/remove/`),
  clear: () => api.delete('/orders/cart/clear/'),
  // Accept the current catalogue prices after checkout reports "price_changed".
  refreshPrices: () => api.post('/orders/cart/refresh-prices/', {}),
}

// ==================== REVIEWS API ====================
export const reviewsAPI = {
  // Get all reviews for a product
  listByProduct: (productId) => api.get(`/products/${productId}/reviews/`),

  // Create a review
  create: (data) => api.post('/products/reviews/create/', data),

  // Get user's own reviews
  myReviews: () => api.get('/products/reviews/my-reviews/'),

  // Get, update or delete a specific review
  get: (reviewId) => api.get(`/products/reviews/${reviewId}/`),
  update: (reviewId, data) => api.put(`/products/reviews/${reviewId}/`, data),
  delete: (reviewId) => api.delete(`/products/reviews/${reviewId}/`),

  // Check if user has reviewed a product
  checkUserReview: (productId) =>
    api.get(`/products/${productId}/check-review/`),
}

// ==================== WISHLIST API ====================
export const wishlistAPI = {
  // Get all wishlist items
  list: () => api.get('/products/wishlist/'),

  // Add product to wishlist
  add: (productId) =>
    api.post('/products/wishlist/add/', { product_id: productId }),

  // Remove product from wishlist
  remove: (productId) => api.delete(`/products/wishlist/remove/${productId}/`),

  // Check if product is in wishlist
  check: (productId) => api.get(`/products/wishlist/check/${productId}/`),

  // Clear entire wishlist
  clear: () => api.delete('/products/wishlist/clear/'),
}

// ==================== PAYMENTS API ====================
export const paymentsAPI = {
  // List user's transactions
  transactions: () => api.get('/payments/transactions/'),

  // Simulate payment for an order
  simulatePayment: (data) => api.post('/payments/simulate/', data),

  // Process refund
  refund: (orderId) => api.post(`/payments/refund/${orderId}/`),

  // Get payment status
  getStatus: (orderId) => api.get(`/payments/status/${orderId}/`),

  // Seller commissions
  sellerCommissions: () => api.get('/payments/seller/commissions/'),
}
