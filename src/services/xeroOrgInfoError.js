// What a failed "fetch organisation info" call to Xero means for the sync.
//
// - HTTP 403: Xero refuses access to this organisation. The token itself still works (other clients on the same
//   Xero connection sync fine), but the Xero user who connected this client no longer has access to it. Retrying
//   every night cannot fix that; someone with access must reconnect it. The message deliberately contains none of
//   the words syncJobs.transient() treats as temporary, so the queue does not retry it.
// - HTTP 401, or a rejection with no message (xero-node sometimes rejects with the raw response): usually the
//   second in which a shared token is being refreshed, so it is marked temporary and the queue retries it.
// - Anything else: reported as Xero gave it.

const ACCESS_REVOKED_MESSAGE = 'Xero refused access to this organisation (HTTP 403). The Xero user who connected it no '
  + 'longer has access to it in Xero. Reconnect it from Verify with a Xero login that can open this organisation.';

function describeOrgInfoError(err) {
  const status = err?.response?.statusCode || err?.statusCode;
  if (status === 403) return { status, accessRevoked: true, message: ACCESS_REVOKED_MESSAGE };
  const detail = err?.message || err?.body?.Detail || err?.body?.Message || (status ? `HTTP ${status}` : 'no error message');
  const temporary = status === 401 || !err?.message;
  return { status, accessRevoked: false, message: `Failed to fetch org info: ${detail}${temporary ? ' (temporary, will retry)' : ''}` };
}

module.exports = { describeOrgInfoError, ACCESS_REVOKED_MESSAGE };
