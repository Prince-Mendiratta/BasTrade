import { describe, it, expect, vi } from "vitest";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ThemeProvider } from "@/components/theme-provider";
import { LoginForm } from "@/components/auth/login-form";

/**
 * The sign-in form is injected with a `signIn` implementation so the component
 * test never touches the network. We assert client-side validation, the error
 * Alert on a rejected sign-in, and the loading/disabled state during submit.
 */
function renderForm(
  signIn: (creds: { email: string; password: string }) => Promise<{ error?: { message?: string } }>,
  onSuccess = vi.fn(),
) {
  return render(
    <ThemeProvider>
      <LoginForm signIn={signIn} onSuccess={onSuccess} />
    </ThemeProvider>,
  );
}

describe("login form", () => {
  it("validates required + well-formed fields before calling sign-in", async () => {
    const user = userEvent.setup();
    const signIn = vi.fn();
    renderForm(signIn);

    // Submit empty → validation errors, no sign-in call.
    await user.click(screen.getByRole("button", { name: /sign in/i }));
    expect(await screen.findByText(/enter your email/i)).toBeInTheDocument();
    expect(screen.getByText(/enter your password/i)).toBeInTheDocument();
    expect(signIn).not.toHaveBeenCalled();

    // A malformed email is rejected too.
    await user.type(screen.getByLabelText(/email/i), "not-an-email");
    await user.type(screen.getByLabelText(/password/i), "secret123");
    await user.click(screen.getByRole("button", { name: /sign in/i }));
    expect(await screen.findByText(/valid email/i)).toBeInTheDocument();
    expect(signIn).not.toHaveBeenCalled();
  });

  it("renders a server error when sign-in is rejected", async () => {
    const user = userEvent.setup();
    const signIn = vi.fn().mockResolvedValue({ error: { message: "Invalid email or password" } });
    renderForm(signIn);

    await user.type(screen.getByLabelText(/email/i), "operator@bastrade.local");
    await user.type(screen.getByLabelText(/password/i), "wrong-password");
    await user.click(screen.getByRole("button", { name: /sign in/i }));

    expect(signIn).toHaveBeenCalledWith({
      email: "operator@bastrade.local",
      password: "wrong-password",
    });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/invalid email or password/i);
  });

  it("shows a loading state and disables submit while signing in", async () => {
    const user = userEvent.setup();
    let resolve!: (v: { error?: { message?: string } }) => void;
    const signIn = vi.fn().mockReturnValue(
      new Promise<{ error?: { message?: string } }>((r) => {
        resolve = r;
      }),
    );
    const onSuccess = vi.fn();
    renderForm(signIn, onSuccess);

    await user.type(screen.getByLabelText(/email/i), "operator@bastrade.local");
    await user.type(screen.getByLabelText(/password/i), "correct-password");
    await user.click(screen.getByRole("button", { name: /sign in/i }));

    // While pending, the submit button is disabled.
    const submit = screen.getByRole("button", { name: /sign(ing)? in/i });
    expect(submit).toBeDisabled();

    // Resolve successfully → onSuccess fires.
    resolve({});
    await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
  });
});
