import Stripe from "stripe";
import { neon } from "@neondatabase/serverless";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const sql = neon(process.env.DATABASE_URL);

const SITE_URL = "https://mein-shop.netlify.app";

export default async (request) => {
  if (request.method !== "POST") {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405 }
    );
  }

  try {
    const body = await request.json();
    const items = body.items;

    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return Response.json(
        { error: "Ungültiger Warenkorb" },
        { status: 400 }
      );
    }

    const cart = items.map((item) => ({
      productId: Number(item.productId),
      quantity: Number(item.quantity)
    }));

    if (cart.some((item) =>
      !Number.isSafeInteger(item.productId) ||
      item.productId <= 0 ||
      !Number.isSafeInteger(item.quantity) ||
      item.quantity <= 0 ||
      item.quantity > 99
    )) {
      return Response.json(
        { error: "Ungültige Produktdaten" },
        { status: 400 }
      );
    }

    const ids = [...new Set(cart.map((item) => item.productId))];

    const products = await sql`
      SELECT id, name, description, price_cents, stock
      FROM products
      WHERE id = ANY(${ids}::bigint[])
        AND active = TRUE
    `;

    const productMap = new Map(
      products.map((product) => [String(product.id), product])
    );

    const lineItems = cart.map((item) => {
      const product = productMap.get(String(item.productId));

      if (!product) {
        throw new Error("Produkt nicht gefunden oder nicht verfügbar");
      }

      if (item.quantity > product.stock) {
        throw new Error(`Nicht genügend Lagerbestand für ${product.name}`);
      }

      return {
        price_data: {
          currency: "eur",
          product_data: {
            name: product.name,
            ...(product.description
              ? { description: product.description }
              : {})
          },
          unit_amount: product.price_cents
        },
        quantity: item.quantity
      };
    });

    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      line_items: lineItems,
      success_url: `${SITE_URL}/?success=true&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${SITE_URL}/?canceled=true`
    });

    return Response.json({
      success: true,
      checkoutUrl: session.url
    });

  } catch (error) {
    console.error("Checkout error:", error);

    return Response.json(
      { error: "Checkout konnte nicht erstellt werden" },
      { status: 400 }
    );
  }
};
