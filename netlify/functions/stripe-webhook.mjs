
import Stripe from "stripe";
import { neon } from "@neondatabase/serverless";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const sql = neon(process.env.DATABASE_URL);

export default async (request) => {
  if (request.method !== "POST") {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405 }
    );
  }

  try {
    const signature = request.headers.get("stripe-signature");
    const payload = await request.text();

    const event = stripe.webhooks.constructEvent(
      payload,
      signature,
      process.env.STRIPE_WEBHOOK_SECRET
    );

    const session = event.data.object;

    const orderId =
      session.metadata?.order_id ||
      session.client_reference_id;

    if (!orderId) {
      throw new Error("Keine Bestellnummer gefunden");
    }

    switch (event.type) {
      case "checkout.session.completed":
      case "checkout.session.async_payment_succeeded": {
        if (session.payment_status === "paid") {
          await sql`
            UPDATE orders
            SET payment_status = 'paid',
                status = 'paid'
            WHERE id = ${orderId}
          `;
        }
        break;
      }

      case "checkout.session.async_payment_failed": {
        await sql`
          UPDATE orders
          SET payment_status = 'failed',
              status = 'payment_failed'
          WHERE id = ${orderId}
        `;
        break;
      }

      case "checkout.session.expired": {
        await sql`
          UPDATE orders
          SET payment_status = 'expired',
              status = 'expired'
          WHERE id = ${orderId}
            AND payment_status != 'paid'
        `;
        break;
      }
    }

    return Response.json({ received: true });

  } catch (error) {
    console.error("Stripe webhook error:", error);

    return Response.json(
      { error: "Webhook konnte nicht verarbeitet werden" },
      { status: 400 }
    );
  }
};
