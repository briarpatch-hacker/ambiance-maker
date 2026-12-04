import { timingSafeEqual } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";

const SECRET_HEADER = "x-origin-secret";

export function proxy(request: NextRequest) {
  const secret = process.env.CF_ORIGIN_SECRET;
  if (!secret) return NextResponse.next();

  const expected = Buffer.from(secret);
  const received = Buffer.from(request.headers.get(SECRET_HEADER) ?? "");
  if (
    received.length === expected.length &&
    timingSafeEqual(received, expected)
  ) {
    return NextResponse.next();
  }

  return new NextResponse("Forbidden", { status: 403 });
}
