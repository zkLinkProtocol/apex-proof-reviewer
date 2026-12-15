"use strict";
// Replace with read-only lookups. The template deliberately fails closed.
module.exports={
  async apex(item) {
    // Compare item.op to the authorized business record and check for duplicates.
    return { matched:false, record:item.key, source:"NOT_CONFIGURED" };
  },
  async risk(item) {
    // Return decision "ALLOW" only after a positive risk result for the same item.
    return { decision:"DENY", record:item.key, source:"NOT_CONFIGURED" };
  }
};
