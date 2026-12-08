const { isStaffManager, staffAllowsLedger } = require('../services/staffPermissions');
const { LEDGERS } = require('../services/ledgers');

// Blocks a staff member from connecting or adding clients in a ledger that is not one of theirs
// (MTA KPI, Manage Staff Members): they would not see the client afterwards. Admins and super admins,
// and staff with no ledger limit, go through unchanged.
function requireStaffLedger(ledgerKey, { getStaffById = require('../db/queries').getStaffById } = {}) {
  return async (req, res, next) => {
    try {
      if (isStaffManager(req.session.staffRole)) return next();
      if (staffAllowsLedger(await getStaffById(req.session.staffId), ledgerKey)) return next();
      const label = LEDGERS[ledgerKey]?.label || ledgerKey;
      return res.status(403).send(`${label} is not one of your ledgers. Ask an admin to add it in MTA KPI, Manage Staff Members.`);
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = { requireStaffLedger };
