import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createAdminClient } from "@/app/lib/supabase/admin";
import { randomString } from "@/app/lib/randomString";

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const code = searchParams.get("code");
  const state = searchParams.get("state") ?? "";
  const origin = `${process.env.NEXT_PUBLIC_PROTOCOL}${process.env.NEXT_PUBLIC_DOMAIN}`;

  if (!code) {
    return NextResponse.redirect(`${origin}/`);
  }

  // Verify the OAuth state nonce to prevent CSRF attacks.
  // `state` from Google is just the nonce. The cookie holds the nonce AND
  // the return path. If they match, the request is legitimate.
  const cookieStore = await cookies();
  let storedNonce = "";
  let returnPath = "/";
  try {
    const raw = cookieStore.get("__oauth_state")?.value ?? "";
    const parsed = JSON.parse(raw);
    storedNonce = parsed.nonce ?? "";
    const rawPath = parsed.returnPath ?? "/";
    // Sanitize: must be a relative path starting with a single /
    returnPath = /^\/(?!\/)/.test(rawPath) ? rawPath : "/";
  } catch {
    // Malformed cookie — treat as missing
  }
  // Clear the nonce cookie immediately regardless of outcome
  cookieStore.delete("__oauth_state");

  if (!state || !storedNonce || state !== storedNonce) {
    return NextResponse.redirect(`${origin}/`);
  }

  try {
    // Exchange authorization code for tokens
    const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        client_id: process.env.GOOGLE_CLIENT_ID!,
        client_secret: process.env.GOOGLE_CLIENT_SECRET!,
        code,
        grant_type: "authorization_code",
        redirect_uri: `${origin}/api/auth/google/callback`,
      }),
    });

    const tokens = await tokenResponse.json();
    if (!tokens.access_token) {
      return NextResponse.redirect(`${origin}/`);
    }

    // Get user profile from Google
    const profileResponse = await fetch(
      "https://www.googleapis.com/oauth2/v2/userinfo",
      { headers: { Authorization: `Bearer ${tokens.access_token}` } },
    );
    const profile = await profileResponse.json();
    if (!profile.email || !profile.id) {
      return NextResponse.redirect(`${origin}/`);
    }

    const supabase = createAdminClient();
    const sessionId = randomString(48);

    // Check if user already exists by google_id
    const { data: existingUser } = await supabase
      .from("users")
      .select("id")
      .eq("google_id", profile.id)
      .single();

    let userId: string;

    if (existingUser) {
      // Update existing user
      await supabase
        .from("users")
        .update({
          avatar: profile.picture || null,
          last_active: new Date().toISOString(),
        })
        .eq("id", existingUser.id);
      userId = existingUser.id;
    } else {
      // 10 tries with numbers 100-399, 10 with 2000-5599, then random fallback names
      let newUserId: string | null = null;
      for (let attempt = 0; attempt < 25 && !newUserId; attempt++) {
        let username = `User${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
        if (attempt < 20) {
          const { data: generated } = await supabase.rpc(
            "generate_random_username",
            { tier: attempt < 10 ? 1 : 2 },
          );
          if (generated) username = generated;
        }

        const { data: newUser, error: insertUserError } = await supabase
          .from("users")
          .insert({
            google_id: profile.id,
            email: profile.email.toLowerCase(),
            username,
            avatar: profile.picture || null,
          })
          .select("id")
          .single();

        if (newUser) {
          newUserId = newUser.id;
        } else if (insertUserError?.code !== "23505") {
          console.error("[auth/callback] Failed to create user:", insertUserError);
          return NextResponse.redirect(`${origin}/`);
        } else if (!insertUserError.message.includes("username")) {
          // google_id conflict: a concurrent request already created this user
          const { data: racedUser } = await supabase
            .from("users")
            .select("id")
            .eq("google_id", profile.id)
            .single();
          if (!racedUser) {
            console.error("[auth/callback] Failed to create user:", insertUserError);
            return NextResponse.redirect(`${origin}/`);
          }
          newUserId = racedUser.id;
        }
      }

      if (!newUserId) {
        console.error("[auth/callback] Could not find a free username");
        return NextResponse.redirect(`${origin}/`);
      }
      userId = newUserId;
    }

    // Create a session row for this device
    const { error: insertSessionError } = await supabase
      .from("sessions")
      .insert({ user_id: userId, session_id: sessionId });

    if (insertSessionError) {
      console.error("[auth/callback] Failed to create session:", insertSessionError);
      return NextResponse.redirect(`${origin}/`);
    }

    // Set session cookie
    const cookieStore = await cookies();
    cookieStore.set("sessionId", sessionId, {
      httpOnly: true,
      secure: process.env.NODE_ENV === "production",
      sameSite: "lax",
      maxAge: 60 * 60 * 24 * 365,
      path: "/",
    });

    return NextResponse.redirect(`${origin}${returnPath}`);
  } catch (err) {
    console.error("[auth/callback] Unexpected error:", err);
    return NextResponse.redirect(`${origin}/`);
  }
}
