export const SCHEMA_VERSION = 1;

// personKey is a seat occupant identifier built from guest id and party index, not a credential.
export const ALLOW_DESPITE_PATTERN = new Set(['personKey']);
const forbidden = /token|secret|hash|code|password|signature|capabilit|inviteLink|qrCodeValue|url$|key$/i;

export const SKIP = Object.freeze({
  invitationSecrets: 'Invitation credentials',
  invitationTokens: 'Token lookup index',
  senderCapabilities: 'Delegated sending credentials',
  recipients: 'Private sender batches',
  publicGuests: 'Token indexed guest projections',
  genderRevealSessionKeys: 'Session identifiers',
  customerGrants: 'Pending access grants',
  platformAdmins: 'Privileged access records',
  adminChallenges: 'Authentication challenges',
  publicLayouts: 'Derived table layouts',
  publicEvent: 'Published event projection',
  publicScene: 'Published scene projection',
  publicSchedule: 'Published schedule projection',
  publicVenue: 'Published venue projection',
  publicStats: 'Derived guest counts',
  publicSummary: 'Derived event summary',
  seatingMigrations: 'Transient migration state',
  eventMaintenance: 'Transient maintenance state',
  customerAudit: 'Separate audit history',
});

// true allows scalar values and scalar lists. Maps require an explicit child schema.
function fields(names, children = {}) {
  const entries = names.trim().split(/\s+/).map(name => [name, true]);
  return Object.freeze({ ...Object.fromEntries(entries), ...children });
}
const list = (names, children) => Object.freeze([fields(names, children)]);

const seatingAccess = fields('role status version createdAt regeneratedAt revokedAt updatedAt');

export const COPY = Object.freeze({
  // fields from weddings.js:733, dashboard.js:3806, dashboard.js:9171, event-publishing.js:12
  weddings: fields(`
    eventCategory eventTitle eventTitleAr coupleName brideName groomName eventDateISO
    eventTimeZone timeEn timeAr venueEn location locationEn invitationLanguage plannerNotes
    status guestGroupMode genderRevealMessageEn genderRevealMessageAr seatingEnabled
    seatingSchemaVersion showInvitationQr invitationTemplate genderRevealTemplate
    musicMode musicVersion musicName ownerUserId createdAt updatedAt completedAt
    statusBeforeCompletion deleting`, {
    schedule: list('titleEn titleAr time timeEn timeAr descriptionEn descriptionAr'),
    hallObjects: list('id type label x y'),
  }),
  'weddings/*/guests': fields(`
    fullName phone side additionalGuests additionalGuestAllowance rsvpStatus rsvpMessage
    tableId tableName seatNumber checkedIn checkedInAt notes inviteSentAt reminderSentAt
    createdAt updatedAt`, {
    seatingAssignments: list('tableId tableName seatNumber label'),
  }),
  // fields from dashboard.js:6891, dashboard.js:8905, seating-utils.js:211
  'weddings/*/tables': fields(`
    id name capacity seatCount shape floorZone x y width height rotation tableColor
    borderColor chairColor guestIds locked createdAt updatedAt`, {
    chairs: list('id seatNumber x y rotation notes vip guestId', {
      assignment: fields('tableId tableName seatNumber guestId partyMemberIndex personKey label isMainGuest'),
    }),
  }),
  'weddings/*/seatAssignments': fields('weddingId tableId chairId guestId partyMemberIndex personKey side seatNumber updatedAt'),
  'weddings/*/seatOccupancy': fields('weddingId tableId chairId occupied updatedAt'),
  'weddings/*/seatedPeople': fields('weddingId guestId personKey tableId chairId side updatedAt'),
  'weddings/*/seatingGuests': fields('fullName side additionalGuests rsvpStatus updatedAt'),
  'weddings/*/checkinGuests': fields('guestId fullName phone side rsvpStatus tableId tableName seatNumber checkedIn checkedInAt updatedAt'),
  'weddings/*/genderRevealResponses': fields('fullName attendance prediction message createdAt'),
  'weddings/*/genderRevealState': fields('boyCount girlCount totalCount lastResponseId updatedAt'),
  'weddings/*/genderRevealResults': fields('boyCount girlCount totalCount updatedAt'),
  'weddings/*/dashboardUsers': fields(`
    userId email role canViewDashboard canEditGuests canEditSeating canCheckIn canManageUsers
    canEditEventDetails canViewEventSettings canExport allowedViews seatingOnly allowedSide
    createdAt updatedAt grantId`),
  // fields from account-access.js:21, account-access.js:33, weddings.js:744
  'users/*/weddingAccess': fields('weddingId eventTitle coupleName brideName groomName eventCategory eventDateISO venueEn location status ownerUserId updatedAt'),
  // fields from functions/index.js:958, functions/index.js:974
  seatingAccess,
  'weddings/*/seatingAccess': seatingAccess,
  clients: fields('name phone email notes linkedEventIds priceFils currency createdAt updatedAt'),
  'clients/*/quotes': fields('number status currency terms notes validUntil createdAt updatedAt', {
    lineItems: list('description quantity unitPriceFils totalFils'),
    totals: fields('subtotalFils discountFils vatFils totalFils'),
  }),
  'clients/*/notes': fields('text priceFils currency interests pinned authorUid authorName createdAt updatedAt'),
  partnerApplications: fields(`
    businessName contactName phone whatsappSame email businessType country otherCountry
    city expectedSales licenseNumber website consent lang status createdAt`),
  customerDirectory: fields('userId email updatedAt'),
  siteSettings: fields('hidden whatsapp updatedAt updatedBy'),
});

const seatingPatterns = new Set([
  'weddings/*/seatAssignments', 'weddings/*/seatOccupancy', 'weddings/*/seatedPeople', 'weddings/*/tables',
]);

export function safeDocumentId(id, pattern) {
  const allowed = seatingPatterns.has(pattern) ? /^[A-Za-z0-9_~-]{1,128}$/ : /^[A-Za-z0-9_-]{1,128}$/;
  if (typeof id !== 'string' || !allowed.test(id)) {
    throw new TypeError('Invalid document ID');
  }
  return id;
}

export function patternFor(path) {
  if (typeof path !== 'string') return null;
  const parts = path.split('/');
  if (parts.length === 3 && parts[1]) parts[1] = '*';
  const pattern = parts.join('/');
  return Object.hasOwn(COPY, pattern) ? pattern : null;
}

export function sanitizeDocument(pattern, id, data, dropped = []) {
  try {
    safeDocumentId(id, pattern);
  } catch {
    dropped.push('$id');
    return null;
  }
  if (!Object.hasOwn(COPY, pattern) || (pattern === 'siteSettings' && id !== 'templateShowcase')) return null;

  function cleanMap(schema, source, depth = 0) {
    const result = {};
    for (const [key, value] of Object.entries(source)) {
      if (!Object.hasOwn(schema, key) || (forbidden.test(key) && !ALLOW_DESPITE_PATTERN.has(key))) {
        dropped.push(key);
        continue;
      }
      result[key] = cleanValue(schema[key], key, value, depth + 1);
    }
    return result;
  }

  function cleanValue(schema, key, value, depth) {
    if (depth > 8) {
      dropped.push(key);
      return null;
    }
    if (value === null) return null;
    if (Array.isArray(value) && (schema === true || Array.isArray(schema))) {
      return value.map(item => cleanValue(schema === true ? true : schema[0], key, item, depth + 1));
    }
    if (schema === true) {
      if (['string', 'number', 'boolean'].includes(typeof value)) return value;
      if (typeof value === 'object' && Object.hasOwn(value, '$double') &&
          Reflect.ownKeys(value).length === 1 && ['NaN', 'Infinity', '-Infinity'].includes(value.$double)) {
        return { $double: value.$double };
      }
      if (typeof value?.toMillis === 'function') {
        const millis = value.toMillis();
        if (Number.isFinite(millis)) return { $ts: millis };
      }
      if (Number.isInteger(value?.seconds) && Number.isInteger(value.nanoseconds)) {
        return { $ts: value.seconds * 1000 + value.nanoseconds / 1e6 };
      }
    } else if (!Array.isArray(schema) && typeof value === 'object' &&
               [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
               !('latitude' in value && 'longitude' in value) && !('path' in value)) {
      return cleanMap(schema, value, depth);
    }
    dropped.push(key);
    return null;
  }

  return { id, data: cleanMap(COPY[pattern], data), dropped };
}
