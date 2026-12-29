import "server-only";
import { NextResponse } from "next/server";

/**
 * What a piece is answered with, by both doors. Out of step is a refusal that
 * carries where to go on, so a sender whose last answer was lost can.
 */
export const pieceAnswer = ({ ok, received }: { ok: boolean; received: number }) =>
  ok
    ? NextResponse.json({ received })
    : NextResponse.json({ error: `That piece does not follow the last one. Go on from ${received}.`, received }, { status: 409 });
