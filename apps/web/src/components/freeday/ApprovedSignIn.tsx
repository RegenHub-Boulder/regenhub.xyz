import Link from "next/link";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { ArrowRight, KeyRound } from "lucide-react";

/** Where sign-in sends an approved guest back to: /freeday, which shows their door code once signed in. */
export const FREEDAY_SIGN_IN = `/auth/login?next=${encodeURIComponent("/freeday")}`;

/**
 * /freeday signed out, for someone already approved (T-1514, U-01). From the approval email (`?approved=1`) it is the
 * whole page: sign in, then the code. Otherwise it is one line above the request form, so an approved guest doesn't
 * think they have to ask again.
 */
export function ApprovedSignIn({ fromEmail }: { fromEmail: boolean }) {
  if (!fromEmail) {
    return (
      <p className="px-6 pt-6 text-center text-sm text-muted" data-testid="freeday-approved-line">
        Already approved?{" "}
        <Link href={FREEDAY_SIGN_IN} className="text-sage underline underline-offset-2 hover:no-underline">
          Sign in to get your door code
        </Link>
      </p>
    );
  }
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
