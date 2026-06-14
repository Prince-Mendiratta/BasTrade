import { useId, useState } from "react";
import { AlertCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Spinner } from "@/components/ui/spinner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from "@/components/ui/field";

/** Result shape returned by the injected sign-in call (mirrors Better Auth). */
export interface SignInResult {
  error?: { message?: string } | null;
}

export interface LoginFormProps {
  /** The sign-in implementation. Injectable so tests run without a network. */
  signIn: (creds: { email: string; password: string }) => Promise<SignInResult>;
  /** Called after a successful sign-in (e.g. to navigate to the dashboard). */
  onSuccess?: () => void | Promise<void>;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

interface FieldErrors {
  email?: string;
  password?: string;
}

function validate(email: string, password: string): FieldErrors {
  const errors: FieldErrors = {};
  if (!email.trim()) errors.email = "Enter your email address.";
  else if (!EMAIL_RE.test(email.trim())) errors.email = "Enter a valid email address.";
  if (!password) errors.password = "Enter your password.";
  return errors;
}

/**
 * Accessible email + password sign-in form. Validates on submit (required +
 * email format), surfaces a rejected sign-in in an Alert (role="alert"), and
 * disables the submit button with a spinner while the request is in flight.
 * Styling is entirely semantic-token based, so it reads well in both themes.
 */
export function LoginForm({ signIn, onSuccess }: LoginFormProps) {
  const emailId = useId();
  const passwordId = useId();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [formError, setFormError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setFormError(null);
    const errors = validate(email, password);
    setFieldErrors(errors);
    if (errors.email || errors.password) return;

    setPending(true);
    try {
      const result = await signIn({ email: email.trim(), password });
      if (result.error) {
        setFormError(result.error.message ?? "Sign-in failed. Please try again.");
        return;
      }
      await onSuccess?.();
    } catch {
      setFormError("Could not reach the server. Please try again.");
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-6">
      {formError ? (
        <Alert variant="destructive" role="alert">
          <AlertCircle />
          <AlertTitle>Unable to sign in</AlertTitle>
          <AlertDescription>{formError}</AlertDescription>
        </Alert>
      ) : null}

      <FieldGroup>
        <Field data-invalid={fieldErrors.email ? true : undefined}>
          <FieldLabel htmlFor={emailId}>Email</FieldLabel>
          <Input
            id={emailId}
            type="email"
            name="email"
            autoComplete="username"
            inputMode="email"
            placeholder="operator@bastrade.local"
            value={email}
            disabled={pending}
            aria-invalid={fieldErrors.email ? true : undefined}
            onChange={(e) => setEmail(e.target.value)}
          />
          {fieldErrors.email ? (
            <FieldError errors={[{ message: fieldErrors.email }]} />
          ) : null}
        </Field>

        <Field data-invalid={fieldErrors.password ? true : undefined}>
          <FieldLabel htmlFor={passwordId}>Password</FieldLabel>
          <Input
            id={passwordId}
            type="password"
            name="password"
            autoComplete="current-password"
            value={password}
            disabled={pending}
            aria-invalid={fieldErrors.password ? true : undefined}
            onChange={(e) => setPassword(e.target.value)}
          />
          {fieldErrors.password ? (
            <FieldError errors={[{ message: fieldErrors.password }]} />
          ) : (
            <FieldDescription>
              The single operator password for this control plane.
            </FieldDescription>
          )}
        </Field>

        <Button type="submit" className="w-full" disabled={pending}>
          {pending ? <Spinner data-icon="inline-start" /> : null}
          {pending ? "Signing in" : "Sign in"}
        </Button>
      </FieldGroup>
    </form>
  );
}
