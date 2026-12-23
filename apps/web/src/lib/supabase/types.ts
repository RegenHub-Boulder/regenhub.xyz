export type MemberType = "cold_desk" | "hot_desk" | "hub_friend" | "day_pass";
export type ApplicationStatus = "pending" | "approved" | "rejected" | "closed";
export type MembershipInterest =
  | "daypass_single"
  | "daypass_5pack"
  | "hot_desk"
  | "reserved_desk"
  | "member_basic"
  | "member_2day"
  | "member_5day";
export type AccessMethod = "nfc" | "pin" | "daycode";
// Free text — concrete plan keys live in apps/web/src/lib/stripe.ts PLANS.
// Typed as string here so adding new plans (social, events, etc.) doesn't
// require touching the DB schema or this file.
export type PlanKey = string;
export type DiscountDuration = "forever" | "repeating";
export type PurchaseKind = "day_pass" | "five_pack";
/** How a membership is paid: card (Stripe), USDC on chain, or subsidized ($0, the hub pays; migration 083). */
export type PaymentRail = "stripe" | "onchain" | "subsidized";
export type OnchainInvoiceStatus =
  | "open"
  | "submitted"
  | "detected"
  | "paid"
  | "expired"
  | "void"
  | "exception";
/** membership = a subscription period; day_pass = one day pass bought with USDC (migration 063). */
export type OnchainInvoiceKind = "membership" | "day_pass";

// Mirrors Stripe.Subscription.Status verbatim
export type StripeSubscriptionStatus =
  | "active"
  | "past_due"
  | "canceled"
  | "incomplete"
  | "incomplete_expired"
  | "trialing"
  | "unpaid"
  | "paused";

export interface Database {
  public: {
    Tables: {
      applications: {
        Row: {
          id: number;
          supabase_user_id: string | null;
          email: string;
          name: string;
          telegram: string | null;
          about: string | null;
          why_join: string | null;
          membership_interest: MembershipInterest;
          status: ApplicationStatus;
          admin_notes: string | null;
          approved_plan_key: PlanKey | null;
          approved_monthly_cents: number | null;
          approved_by: number | null;
          rejected_by: number | null;
          rejected_at: string | null;
          discount_cents: number | null;
          discount_duration: DiscountDuration | null;
          discount_months: number | null;
          discount_note: string | null;
          stripe_checkout_session_id: string | null;
          stripe_checkout_url: string | null;
          checkout_sent_at: string | null;
          checkout_completed_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          supabase_user_id?: string | null;
          email: string;
          name: string;
          telegram?: string | null;
          about?: string | null;
          why_join?: string | null;
          membership_interest?: MembershipInterest;
          status?: ApplicationStatus;
          admin_notes?: string | null;
          approved_plan_key?: PlanKey | null;
          approved_monthly_cents?: number | null;
          approved_by?: number | null;
          rejected_by?: number | null;
          rejected_at?: string | null;
          discount_cents?: number | null;
          discount_duration?: DiscountDuration | null;
          discount_months?: number | null;
          discount_note?: string | null;
          stripe_checkout_session_id?: string | null;
          stripe_checkout_url?: string | null;
          checkout_sent_at?: string | null;
          checkout_completed_at?: string | null;
        };
        Update: Partial<Database["public"]["Tables"]["applications"]["Insert"]>;
        Relationships: [];
      };
      members: {
        Row: {
          id: number;
          supabase_user_id: string | null;
          name: string;
          email: string | null;
          telegram_username: string | null;
          ethereum_address: string | null;
          did: string | null;
          nfc_key_address: string | null;
          pin_code: string | null;
          pin_code_slot: number | null;
          member_type: MemberType;
          is_coop_member: boolean;
          is_admin: boolean;
          is_ops_admin: boolean;
          disabled: boolean;
          day_passes_balance: number;
          bio: string | null;
          skills: string[] | null;
          profile_photo_url: string | null;
          /** null = not asked yet; see lib/memberDirectory.ts (migration 065). */
          show_in_directory: boolean | null;
          working_on: string | null;
          links: string[];
          show_rsvps: boolean;
          stripe_customer_id: string | null;
          approved_for_daily: boolean;
          approved_for_daily_at: string | null;
          approved_for_daily_by: number | null;
          approved_for_full: boolean;
          approved_for_full_at: string | null;
          approved_for_full_by: number | null;
          member_approved?: boolean;
          member_approved_at?: string | null;
          member_approved_by?: number | null;
          desk_access?: boolean;
          desk_access_at?: string | null;
          desk_access_by?: number | null;
          desk_asked_at?: string | null;
          regenos_synced_role: string | null;
          regenos_synced_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          id?: number;
          supabase_user_id?: string | null;
          name: string;
          email?: string | null;
          telegram_username?: string | null;
          ethereum_address?: string | null;
          did?: string | null;
          nfc_key_address?: string | null;
          pin_code?: string | null;
          pin_code_slot?: number | null;
          member_type: MemberType;
          is_coop_member?: boolean;
          is_admin?: boolean;
          is_ops_admin?: boolean;
          disabled?: boolean;
          day_passes_balance?: number;
          bio?: string | null;
          skills?: string[] | null;
          profile_photo_url?: string | null;
          show_in_directory?: boolean | null;
          working_on?: string | null;
          links?: string[];
          show_rsvps?: boolean;
          stripe_customer_id?: string | null;
          approved_for_daily?: boolean;
          approved_for_daily_at?: string | null;
          approved_for_daily_by?: number | null;
          approved_for_full?: boolean;
          approved_for_full_at?: string | null;
          approved_for_full_by?: number | null;
          member_approved?: boolean;
          member_approved_at?: string | null;
          member_approved_by?: number | null;
          desk_access?: boolean;
          desk_access_at?: string | null;
          desk_access_by?: number | null;
          desk_asked_at?: string | null;
          regenos_synced_role?: string | null;
          regenos_synced_at?: string | null;
        };
        Update: Partial<Database["public"]["Tables"]["members"]["Insert"]>;
        Relationships: [];
      };
      day_passes: {
        Row: {
          id: number;
          member_id: number;
          allowed_uses: number;
          used_count: number;
          expires_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: Omit<Database["public"]["Tables"]["day_passes"]["Row"], "id" | "created_at" | "updated_at">;
        Update: Partial<Database["public"]["Tables"]["day_passes"]["Insert"]>;
        Relationships: [];
      };
      day_codes: {
        Row: {
          id: number;
          day_pass_id: number | null;
          member_id: number | null;
          label: string | null;
          code: string;
          pin_slot: number;
          issued_at: string;
          expires_at: string | null;
          revoked_at: string | null;
          is_active: boolean;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          day_pass_id?: number | null;
          member_id?: number | null;
          label?: string | null;
          code: string;
          pin_slot: number;
          issued_at?: string;
          expires_at?: string | null;
          revoked_at?: string | null;
          is_active?: boolean;
        };
        Update: Partial<Database["public"]["Tables"]["day_codes"]["Insert"]>;
        Relationships: [];
      };
      access_logs: {
        Row: {
          id: number;
          member_id: number | null;
          method: AccessMethod;
          slot: number | null;
          result: "granted" | "denied";
          note: string | null;
          created_at: string;
        };
        Insert: Omit<Database["public"]["Tables"]["access_logs"]["Row"], "id" | "created_at">;
        Update: never;
        Relationships: [];
      };
      interests: {
        Row: {
          id: number;
          email: string;
          name: string | null;
          source_path: string | null;
          interests: string[];
          resend_contact_id: string | null;
          member_id: number | null;
          created_at: string;
        };
        Insert: {
          email: string;
          name?: string | null;
          source_path?: string | null;
          interests?: string[];
          resend_contact_id?: string | null;
          member_id?: number | null;
        };
        Update: Partial<Database["public"]["Tables"]["interests"]["Insert"]>;
        Relationships: [];
      };
      subscriptions: {
        Row: {
          id: number;
          member_id: number;
          onchain_coupon?: import("../onchain/discount").OnchainCoupon | null;
          onchain_coupon_start?: string | null;
          payment_rail: PaymentRail;
          wallet_id: number | null;
          stripe_subscription_id: string | null;
          stripe_customer_id: string | null;
          stripe_price_id: string | null;
          plan_key: PlanKey;
          monthly_cents: number;
          net_cents: number | null;
          status: StripeSubscriptionStatus;
          current_period_end: string | null;
          cancel_at_period_end: boolean;
          canceled_at: string | null;
          past_due_since: string | null;
          access_disabled_at: string | null;
          discount_cents: number | null;
          discount_duration: DiscountDuration | null;
          discount_months: number | null;
          discount_note: string | null;
          admin_canceled_at?: string | null;
          admin_canceled_by?: number | null;
          admin_cancel_reason?: string | null;
          admin_cancel_mode?: "now" | "period_end" | null;
          admin_cancel_ends_at?: string | null;
          admin_cancel_audit_id?: number | null;
          /** A desk → daily switch waiting for the paid period to end (migration 060). */
          pending_plan_key?: PlanKey | null;
          pending_plan_at?: string | null;
          pending_plan_from?: PlanKey | null;
          pending_plan_schedule_id?: string | null;
          /** Card: a landed switch's schedule still to release (migration 060). */
          landed_schedule_id?: string | null;
          /** Subsidized rail (migration 083): why the hub pays it, and an optional date to look at it again. */
          subsidy_reason?: string | null;
          subsidy_review_on?: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          member_id: number;
          onchain_coupon?: import("../onchain/discount").OnchainCoupon | null;
          onchain_coupon_start?: string | null;
          payment_rail?: PaymentRail;
          wallet_id?: number | null;
          stripe_subscription_id?: string | null;
          stripe_customer_id?: string | null;
          stripe_price_id?: string | null;
          plan_key: PlanKey;
          monthly_cents: number;
          net_cents?: number | null;
          status: StripeSubscriptionStatus;
          current_period_end?: string | null;
          cancel_at_period_end?: boolean;
          canceled_at?: string | null;
          past_due_since?: string | null;
          access_disabled_at?: string | null;
          discount_cents?: number | null;
          discount_duration?: DiscountDuration | null;
          discount_months?: number | null;
          discount_note?: string | null;
          admin_canceled_at?: string | null;
          admin_canceled_by?: number | null;
          admin_cancel_reason?: string | null;
          admin_cancel_mode?: "now" | "period_end" | null;
          admin_cancel_ends_at?: string | null;
          admin_cancel_audit_id?: number | null;
          /** A desk → daily switch waiting for the paid period to end (migration 060). */
          pending_plan_key?: PlanKey | null;
          pending_plan_at?: string | null;
          pending_plan_from?: PlanKey | null;
          pending_plan_schedule_id?: string | null;
          landed_schedule_id?: string | null;
          subsidy_reason?: string | null;
          subsidy_review_on?: string | null;
        };
        Update: Partial<Database["public"]["Tables"]["subscriptions"]["Insert"]>;
        Relationships: [];
      };
      member_wallets: {
        Row: {
          id: number;
          member_id: number;
          chain_family: "evm";
          address: string;
          address_normalized: string;
          verification_method: "signature" | "admin_prior_payment";
          verified_at: string;
          verified_by: number | null;
          revoked_at: string | null;
          created_at: string;
        };
        Insert: {
          member_id: number;
          chain_family?: "evm";
          address: string;
          verification_method: "signature" | "admin_prior_payment";
          verified_at?: string;
          verified_by?: number | null;
          revoked_at?: string | null;
        };
        Update: Partial<Database["public"]["Tables"]["member_wallets"]["Insert"]>;
        Relationships: [];
      };
      wallet_verification_challenges: {
        Row: {
          id: number;
          member_id: number;
          address_normalized: string;
          nonce_hash: string;
          message: string;
          expires_at: string;
          consumed_at: string | null;
          purpose: "link" | "move";
          move_from_wallet_id: number | null;
          created_at: string;
        };
        Insert: {
          member_id: number;
          address_normalized: string;
          nonce_hash: string;
          message: string;
          expires_at: string;
          consumed_at?: string | null;
          purpose?: "link" | "move";
          move_from_wallet_id?: number | null;
        };
        Update: Partial<Database["public"]["Tables"]["wallet_verification_challenges"]["Insert"]>;
        Relationships: [];
      };
      onchain_invoices: {
        Row: {
          id: number;
          /** null for a day pass bought with USDC (kind = 'day_pass'). */
          subscription_id: number | null;
          kind: OnchainInvoiceKind;
          /** The paying wallet of a day_pass invoice; null on membership invoices (they pay from the subscription's wallet). */
          wallet_id: number | null;
          member_id: number;
          period_start: string;
          period_end: string;
          due_at: string;
          plan_key?: string | null;
          coupon_code?: string | null;
          coupon_discount_cents?: number;
          base_amount_cents: number;
          discount_bps: number;
          amount_cents: number;
          amount_usdc_micros: number;
          chain_id: number;
          token_contract: string;
          treasury_address: string;
          status: OnchainInvoiceStatus;
          submitted_tx_hash: string | null;
          submitted_at: string | null;
          detected_at: string | null;
          paid_at: string | null;
          exception_reason: string | null;
          reminder_sent_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          subscription_id?: number | null;
          kind?: OnchainInvoiceKind;
          wallet_id?: number | null;
          member_id: number;
          period_start: string;
          period_end: string;
          due_at: string;
          plan_key?: string | null;
          coupon_code?: string | null;
          coupon_discount_cents?: number;
          base_amount_cents: number;
          discount_bps?: number;
          amount_cents: number;
          amount_usdc_micros: number;
          chain_id?: number;
          token_contract?: string;
          treasury_address?: string;
          status?: OnchainInvoiceStatus;
          submitted_tx_hash?: string | null;
          submitted_at?: string | null;
          detected_at?: string | null;
          paid_at?: string | null;
          exception_reason?: string | null;
          reminder_sent_at?: string | null;
        };
        Update: Partial<Database["public"]["Tables"]["onchain_invoices"]["Insert"]>;
        Relationships: [];
      };
      onchain_payments: {
        Row: {
          id: number;
          invoice_id: number;
          member_id: number;
          chain_id: number;
          tx_hash: string;
          log_index: number;
          block_number: number;
          block_hash: string;
          from_address: string;
          to_address: string;
          token_contract: string;
          amount_micros: number;
          chain_status: "included" | "safe" | "finalized" | "reorged";
          match_status: "credited" | "exception" | "rejected";
          exception_reason: string | null;
          observed_at: string;
          credited_at: string | null;
          effects_claimed_at: string | null;
          effects_completed_at: string | null;
          raw_log: unknown;
        };
        Insert: {
          invoice_id: number;
          member_id: number;
          chain_id: number;
          tx_hash: string;
          log_index: number;
          block_number: number;
          block_hash: string;
          from_address: string;
          to_address: string;
          token_contract: string;
          amount_micros: number;
          chain_status: "included" | "safe" | "finalized" | "reorged";
          match_status: "credited" | "exception" | "rejected";
          exception_reason?: string | null;
          credited_at?: string | null;
          effects_claimed_at?: string | null;
          effects_completed_at?: string | null;
          raw_log?: unknown;
        };
        Update: Partial<Database["public"]["Tables"]["onchain_payments"]["Insert"]>;
        Relationships: [];
      };
      onchain_relay_jobs: {
        Row: {
          invoice_id: number;
          member_id: number;
          wallet_id: number;
          from_address: string;
          token_contract: string;
          treasury_address: string;
          amount_usdc_micros: number;
          authorization_nonce: string;
          valid_after: number;
          valid_before: number;
          signature: string | null;
          status: "prepared" | "signed" | "submitting" | "submitted" | "expired";
          authorization_from_block: number;
          submitted_tx_hash: string | null;
          attempts: number;
          last_error: string | null;
          signed_at: string | null;
          submitted_at: string | null;
          created_at: string;
          updated_at: string;
        };
        Insert: {
          invoice_id: number;
          member_id: number;
          wallet_id: number;
          from_address: string;
          token_contract: string;
          treasury_address: string;
          amount_usdc_micros: number;
          authorization_nonce: string;
          valid_after: number;
          valid_before: number;
          signature?: string | null;
          status?: "prepared" | "signed" | "submitting" | "submitted" | "expired";
          authorization_from_block: number;
          submitted_tx_hash?: string | null;
          attempts?: number;
          last_error?: string | null;
          signed_at?: string | null;
          submitted_at?: string | null;
        };
        Update: Partial<Database["public"]["Tables"]["onchain_relay_jobs"]["Insert"]>;
        Relationships: [];
      };
      onchain_relay_worker: {
        Row: {
          singleton: boolean;
          lease_token: string | null;
          lease_claimed_at: string | null;
          updated_at: string;
        };
        Insert: {
          singleton?: boolean;
          lease_token?: string | null;
          lease_claimed_at?: string | null;
        };
        Update: Partial<Database["public"]["Tables"]["onchain_relay_worker"]["Insert"]>;
        Relationships: [];
      };
      purchases: {
        Row: {
          id: number;
          member_id: number | null;
          stripe_checkout_session: string | null;
          stripe_payment_intent: string | null;
          kind: PurchaseKind;
          amount_cents: number;
          passes_granted: number;
          email: string | null;
          /** Set for a pass bought with USDC; stripe_checkout_session for a card purchase. */
          onchain_invoice_id: number | null;
          created_at: string;
        };
        Insert: {
          member_id?: number | null;
          stripe_checkout_session?: string | null;
          stripe_payment_intent?: string | null;
          kind: PurchaseKind;
          amount_cents: number;
          passes_granted: number;
          email?: string | null;
          onchain_invoice_id?: number | null;
        };
        Update: Partial<Database["public"]["Tables"]["purchases"]["Insert"]>;
        Relationships: [];
      };
      pass_grants: {
        Row: {
          id: number;
          member_id: number;
          subscription_id: number | null;
          stripe_invoice_id: string | null;
          billing_event_key: string;
          plan_key: PlanKey;
          passes_granted: number;
          created_at: string;
        };
        Insert: {
          member_id: number;
          subscription_id?: number | null;
          stripe_invoice_id?: string | null;
          billing_event_key: string;
          plan_key: PlanKey;
          passes_granted: number;
        };
        Update: Partial<Database["public"]["Tables"]["pass_grants"]["Insert"]>;
        Relationships: [];
      };
      lock_sync_runs: {
        Row: {
          id: number;
          triggered_by: number | null;
          synced: number;
          failed: number;
          partial: number;
          // Per-member results returned by the lock-sync API. Schema:
          // { name, slot, action: "set"|"clear", ok: boolean, partial?: string[] }
          results: unknown;
          created_at: string;
        };
        Insert: {
          triggered_by?: number | null;
          synced: number;
          failed: number;
          partial: number;
          results?: unknown;
        };
        Update: Partial<Database["public"]["Tables"]["lock_sync_runs"]["Insert"]>;
        Relationships: [];
      };
      digest_notes: {
        Row: {
          id: number;
          note: string;
          author_member_id: number | null;
          created_at: string;
          consumed_at: string | null;
        };
        Insert: {
          note: string;
          author_member_id?: number | null;
        };
        Update: Partial<Database["public"]["Tables"]["digest_notes"]["Insert"]> & {
          consumed_at?: string | null;
        };
        Relationships: [];
      };
      admin_actions: {
        Row: {
          id: number;
          actor_member_id: number | null;
          action: string;
          target_table: string | null;
          target_id: string | null;
          idempotency_key: string | null;
          payload: Record<string, unknown>;
          created_at: string;
        };
        Insert: {
          actor_member_id?: number | null;
          action: string;
          target_table?: string | null;
          target_id?: string | null;
          idempotency_key?: string | null;
          payload?: Record<string, unknown>;
        };
        Update: Partial<Database["public"]["Tables"]["admin_actions"]["Insert"]>;
        Relationships: [];
      };
      /** One per admin cancel request (migration 059). Written only by the 059 functions; never rewritten. */
      admin_cancel_operations: {
        Row: {
          id: number;
          subscription_id: number;
          rail: PaymentRail;
          actor_member_id: number;
          reason: string | null;
          mode: "now" | "period_end";
          void_invoices: boolean;
          created_at: string;
          stripe_done_at: string | null;
          recorded_at: string | null;
          door_done_at: string | null;
          finished_at: string | null;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      /** A card desk → daily switch request (migration 060). Written only by its SQL functions. */
      plan_switch_operations: {
        Row: {
          id: number;
          subscription_id: number;
          actor_member_id: number | null;
          from_plan: string;
          to_plan: string;
          created_at: string;
          create_started_at: string | null;
          cancel_at_period_end_before: boolean | null;
          schedule_id: string | null;
          effective_at: string | null;
          recorded_at: string | null;
          outcome: "scheduled" | "refused" | "abandoned" | null;
          finished_at: string | null;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      /** Each Stripe invoice void of a card admin cancel operation (migration 059). Written only by admin_cancel_stripe_void(). */
      admin_cancel_stripe_voids: {
        Row: {
          operation_id: number;
          invoice_id: string;
          outcome: "pending" | "voided" | "failed";
          updated_at: string;
        };
        Insert: never;
        Update: never;
        Relationships: [];
      };
      webhook_events: {
        Row: {
          id: number;
          stripe_event_id: string;
          event_type: string;
          status: "processing" | "ok" | "data_error" | "error";
          error_message: string | null;
          member_id: number | null;
          duration_ms: number | null;
          received_at: string;
          completed_at: string | null;
        };
        Insert: {
          stripe_event_id: string;
          received_at?: string;
          event_type: string;
          status?: "processing" | "ok" | "data_error" | "error";
          error_message?: string | null;
          member_id?: number | null;
          duration_ms?: number | null;
        };
        Update: Partial<Database["public"]["Tables"]["webhook_events"]["Insert"]> & {
          completed_at?: string | null;
          status?: "processing" | "ok" | "data_error" | "error";
          error_message?: string | null;
          duration_ms?: number | null;
        };
        Relationships: [];
      };
    };
    Views: { [_ in never]: never };
    Functions: {
      decrement_day_pass_balance: {
        Args: { p_member_id: number; p_amount?: number };
        Returns: number;
      };
      increment_day_pass_balance: {
        Args: { p_member_id: number; p_amount: number };
        Returns: number;
      };
      bind_member_wallet: {
        Args: {
          p_member_id: number;
          p_address: string;
          p_verification_method: "signature" | "admin_prior_payment";
          p_verified_by?: number | null;
        };
        Returns: number;
      };
      move_member_wallet: {
        Args: { p_member_id: number; p_address: string; p_from_wallet_id: number };
        Returns: number;
      };
      unlink_member_wallet: {
        Args: { p_member_id: number; p_wallet_id: number };
        Returns: number;
      };
      wallet_release_blocker: {
        Args: { p_wallet_id: number };
        Returns: "live_subscription" | "open_invoice" | "relay_in_flight" | null;
      };
      credit_onchain_invoice: {
        Args: {
          p_invoice_id: number;
          p_tx_hash: string;
          p_log_index: number;
          p_block_number: number;
          p_block_hash: string;
          p_from_address: string;
          p_to_address: string;
          p_token_contract: string;
          p_amount_micros: number;
          p_chain_status: string;
          p_raw_log?: unknown;
        };
        Returns: Array<{
          payment_id: number;
          member_id: number;
          subscription_id: number;
          plan_key: string;
          period_end: string;
          was_new: boolean;
          /** "exception": paid after an admin cancel; recorded, not credited (migration 059). */
          match_status: "credited" | "exception";
        }>;
      };
      admin_cancel_in_progress: { Args: { p_subscription_id: number }; Returns: boolean };
      /** The plan_switch_operations row (new, or the unfinished one) plus `resumed`. Refuses (P0001) during an admin cancel. */
      begin_plan_switch: { Args: { p_subscription_id: number; p_actor: number | null; p_from: string; p_to: string }; Returns: unknown };
      plan_switch_schedule_made: { Args: { p_operation_id: number; p_schedule_id: string }; Returns: unknown };
      record_plan_switch: { Args: { p_operation_id: number; p_effective_at: string }; Returns: unknown };
      decide_plan_switch: { Args: { p_operation_id: number; p_outcome: "refused" | "abandoned" }; Returns: unknown };
      finish_plan_switch: { Args: { p_operation_id: number }; Returns: null };
      /** False once the request is decided: no create may start then. */
      plan_switch_create_started: { Args: { p_operation_id: number }; Returns: boolean };
      plan_switch_note_cancel: { Args: { p_operation_id: number; p_cancel_at_period_end: boolean }; Returns: boolean };
      /** Clears a landed switch and writes its plan_switch_completed audit row, in one transaction. */
      complete_plan_switch: {
        Args: { p_subscription_id: number; p_member_id: number; p_rail: string; p_from: string; p_to: string;
          p_door?: { door_slot_cleared: number | null; door_clear_failed: boolean } | null };
        Returns: null;
      };
      begin_admin_cancel: {
        Args: { p_subscription_id: number; p_mode: "now" | "period_end"; p_actor: number | null; p_reason: string | null; p_void_open: boolean };
        /** The admin_cancel_operations row (new, or the unfinished one, unchanged) plus `resumed`. */
        Returns: unknown;
      };
      record_admin_cancel: {
        Args: { p_operation_id: number; p_stripe?: { already_canceled: boolean } | null };
        Returns: unknown;
      };
      admin_cancel_stripe_done: { Args: { p_operation_id: number }; Returns: null };
      admin_cancel_stripe_void: {
        Args: { p_operation_id: number; p_invoice_id: string; p_outcome: "pending" | "voided" | "failed" };
        Returns: null;
      };
      abandon_admin_cancel: { Args: { p_operation_id: number }; Returns: boolean | null };
      admin_cancel_door_due: { Args: { p_operation_id: number }; Returns: boolean };
      /** Migration 083: start or change a member's subsidized membership, approve them, audit it. */
      set_subsidized_membership: {
        Args: { p_member_id: number; p_plan_key: string; p_reason: string; p_review_on: string | null; p_actor: number; p_desk: boolean };
        Returns: {
          subscription_id: number; outcome: "started" | "changed"; from_plan_key: string | null; audit_id: number;
          previous: Record<string, unknown>;
        };
      };
      end_subsidized_membership: {
        Args: { p_subscription_id: number; p_actor: number; p_reason: string | null };
        Returns: { outcome: "ended" | "already_ended"; member_id: number; plan_key: string };
      };
      undo_subsidized_membership: {
        Args: { p_subscription_id: number; p_actor: number; p_why: string; p_previous?: Record<string, unknown> | null };
        Returns: boolean;
      };
      finish_admin_cancel: {
        Args: { p_operation_id: number; p_door?: { door_slot_cleared: number | null; door_clear_failed: boolean } | null };
        Returns: boolean;
      };
      admin_cancel_due: {
        Args: { p_subscription_id: number };
        Returns: boolean;
      };
      end_admin_cancel_period: {
        Args: { p_subscription_id: number; p_door?: { door_slot_cleared: number | null; door_clear_failed: boolean } | null };
        Returns: boolean;
      };
      find_stale_member_links: {
        Args: Record<string, never>;
        Returns: Array<{
          member_id: number;
          email: string | null;
          name: string;
          supabase_user_id: string | null;
          has_did: boolean;
        }>;
      };
      current_auth_user_for_email: {
        Args: { target_email: string };
        Returns: string | null;
      };
    };
    CompositeTypes: { [_ in never]: never };
    Enums: {
      member_type: MemberType;
      access_method: AccessMethod;
    };
  };
}

// Convenience row types
export type Application = Database["public"]["Tables"]["applications"]["Row"];
export type Member = Database["public"]["Tables"]["members"]["Row"];
export type DayPass = Database["public"]["Tables"]["day_passes"]["Row"];
export type DayCode = Database["public"]["Tables"]["day_codes"]["Row"];
export type AccessLog = Database["public"]["Tables"]["access_logs"]["Row"];
export type Interest = Database["public"]["Tables"]["interests"]["Row"];
export type Subscription = Database["public"]["Tables"]["subscriptions"]["Row"];
export type MemberWallet = Database["public"]["Tables"]["member_wallets"]["Row"];
export type OnchainInvoice = Database["public"]["Tables"]["onchain_invoices"]["Row"];
export type OnchainPayment = Database["public"]["Tables"]["onchain_payments"]["Row"];
export type Purchase = Database["public"]["Tables"]["purchases"]["Row"];
export type PassGrant = Database["public"]["Tables"]["pass_grants"]["Row"];
export type WebhookEvent = Database["public"]["Tables"]["webhook_events"]["Row"];
export type LockSyncRun = Database["public"]["Tables"]["lock_sync_runs"]["Row"];

export interface LockSyncResultRow {
  name: string;
  slot: number;
  action: "set" | "clear";
  ok: boolean;
  partial?: string[];
}

export const INTEREST_OPTIONS = [
  { value: "membership", label: "Desk membership" },
  { value: "day_pass", label: "Day passes" },
  { value: "events", label: "Events & gatherings" },
  { value: "telegram", label: "Community Telegram" },
] as const;

export type InterestKey = (typeof INTEREST_OPTIONS)[number]["value"];
