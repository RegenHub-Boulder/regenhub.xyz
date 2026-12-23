import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ArrowRight, KeyRound } from "lucide-react";

/** Where sign-in sends an approved guest back to: /freeday, which shows their door code once signed in. */
export const FREEDAY_SIGN_IN = `/auth/login?next=${encodeURIComponent("/freeday")}`;

/**
 * /freeday signed out, from the approval email's link (`?approved=1`; T-1514, U-01): sign in with the email you asked
 * with, then the door code. The page can't see the claim before sign-in, so it doesn't say "approved".
 */
export function ApprovedSignIn() {
  return (
    <div className="min-h-[60vh] flex items-center justify-center px-6">
      <Card className="glass-panel-strong max-w-md w-full">
        <CardContent className="p-10 text-center" data-testid="freeday-approved-signin">
          <KeyRound className="w-12 h-12 text-sage mx-auto mb-4" />
          <h1 className="text-2xl font-bold text-forest mb-3">Get your free day door code</h1>
          <p className="text-muted mb-6">
            Sign in with the email you asked with. Once you&apos;re approved, your door code is on the next page; get it
            when you&apos;re here.
          </p>
          <Link href={FREEDAY_SIGN_IN}>
            <Button className="btn-primary-glass gap-2">
              Sign in to get my door code
              <ArrowRight className="w-4 h-4" />
            </Button>
          </Link>
          <p className="text-sm text-muted mt-6">
            Haven&apos;t asked yet?{" "}
            <Link href="/freeday" className="text-sage underline underline-offset-2 hover:no-underline">Ask for a free day</Link>
          </p>
        </CardContent>
      </Card>
    </div>
  );
}
