import { defineSchedule } from "eve/schedules";

import { runReviewDeliveryTick } from "../../lib/review-delivery.ts";

// One application-managed dispatcher. Vercel wakes it in UTC hourly (minute 0,
// aligned with the other schedules so Neon can scale to zero between runs);
// owner-local timing, DST, quiet hours, leases, retries, and deduplication are
// resolved by the canonical review delivery service.
export default defineSchedule({
  cron: "0 * * * *",
  run({ waitUntil }) {
    waitUntil(
      runReviewDeliveryTick().catch((error) => {
        console.error("Scheduled review delivery tick failed", error);
      }),
    );
  },
});
