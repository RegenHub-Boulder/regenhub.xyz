/** Words the waive's server code and the member page share (lib/invoiceWaive.ts, components/admin/WaiveInvoice.tsx);
 *  its own file so the client component imports no server code. */

/** A card waive stops our past-due clock; Stripe keeps its own status until a paid invoice. */
export const PAST_DUE_CARD =
  "The past-due clock is stopped, so the door stays; Stripe may still show the subscription past due until its next paid invoice.";
