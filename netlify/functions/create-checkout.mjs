
import Stripe from "stripe";
import { neon } from "@neondatabase/serverless";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const sql = neon(process.env.DATABASE_URL);

// Deine richtige Website-Adresse
const SITE_URL = "https://senolwebdesign.de";

export default async (request) => {
  if (request.method !== "POST") {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405 }
    );
  }

  let orderId = null;

  try {
    // Prüfen, ob die Umgebungsvariablen vorhanden sind
    if (
      !process.env.STRIPE_SECRET_KEY ||
      !process.env.DATABASE_URL
    ) {
      throw new Error("Datenbank- oder Stripe-Schlüssel fehlt");
    }

    const body = await request.json();
    const { items, customer } = body;

    // Warenkorb prüfen
    if (
      !Array.isArray(items) ||
      items.length === 0 ||
      items.length > 50
    ) {
      return Response.json(
        { error: "Ungültiger Warenkorb" },
        { status: 400 }
      );
    }

    // Kundendaten prüfen
    if (
      !customer ||
      typeof customer.name !== "string" ||
      !customer.name.trim() ||
      typeof customer.phone !== "string" ||
      !customer.phone.trim()
    ) {
      return Response.json(
        { error: "Name oder Telefonnummer fehlt" },
        { status: 400 }
      );
    }

    const orderType = customer.orderType;

    if (!["delivery", "pickup"].includes(orderType)) {
      return Response.json(
        { error: "Ungültige Bestellart" },
        { status: 400 }
      );
    }

    if (
      orderType === "delivery" &&
      (
        !customer.street?.trim() ||
        !customer.houseNumber?.trim() ||
        !customer.zip?.trim() ||
        !customer.city?.trim()
      )
    ) {
      return Response.json(
        { error: "Lieferadresse unvollständig" },
        { status: 400 }
      );
    }

    // Warenkorb validieren und gleiche Produkte zusammenfassen
    const cartMap = new Map();

    for (const item of items) {
      const productId = Number(item.productId);
      const quantity = Number(item.quantity);

      if (
        !Number.isSafeInteger(productId) ||
        productId <= 0 ||
        !Number.isSafeInteger(quantity) ||
        quantity <= 0 ||
        quantity > 99
      ) {
        return Response.json(
          { error: "Ungültige Produktdaten" },
          { status: 400 }
        );
      }

      const newQuantity =
        (cartMap.get(productId) || 0) + quantity;

      if (newQuantity > 99) {
        return Response.json(
          { error: "Maximale Produktmenge überschritten" },
          { status: 400 }
        );
      }

      cartMap.set(productId, newQuantity);
    }

    const cart = Array.from(cartMap, ([productId, quantity]) => ({
      productId,
      quantity
    }));

    const ids = cart.map((item) => item.productId);

    // Produktpreise und Lagerbestand direkt aus Neon abrufen
    const products = await sql`
      SELECT id, name, description, price_cents, stock
      FROM products
      WHERE id = ANY(${ids}::bigint[])
        AND active = TRUE
    `;

    const productMap = new Map(
      products.map((product) => [
        String(product.id),
        product
      ])
    );

    let subtotal = 0;

    const lineItems = cart.map((item) => {
      const product = productMap.get(
        String(item.productId)
      );

      if (!product) {
        throw new Error(
          "Produkt nicht gefunden oder nicht verfügbar"
        );
      }

      const price = Number(product.price_cents);
      const stock = Number(product.stock);

      if (
        !Number.isSafeInteger(price) ||
        price < 0
      ) {
        throw new Error("Ungültiger Produktpreis");
      }

      if (item.quantity > stock) {
        throw new Error(
          `Nicht genügend Lagerbestand für ${product.name}`
        );
      }

      subtotal += price * item.quantity;

      return {
        price_data: {
          currency: "eur",
          product_data: {
            name: product.name,
            ...(product.description
              ? { description: product.description }
              : {})
          },
          unit_amount: price
        },
        quantity: item.quantity
      };
    });

    // Lieferkosten: 2,50 € unter 30 €, sonst kostenlos
    const deliveryFee =
      orderType === "delivery" && subtotal < 3000
        ? 250
        : 0;

    const total = subtotal + deliveryFee;

    // Kundennamen aufteilen
    const nameParts = customer.name.trim().split(/\s+/);
    const firstName = nameParts.shift() || "";
    const lastName = nameParts.join(" ");

    // Kunden in Neon speichern
    const customerRows = await sql`
      INSERT INTO customers (
        first_name,
        last_name,
        phone
      )
      VALUES (
        ${firstName},
        ${lastName},
        ${customer.phone.trim()}
      )
      RETURNING id
    `;

    const customerId = customerRows[0].id;

    // Bestellung in Neon speichern
    const orderRows = await sql`
      INSERT INTO orders (
        customer_id,
        total_cents,
        delivery_fee_cents,
        order_type,
        street,
        house_number,
        zip,
        city,
        note,
        status,
        payment_status
      )
      VALUES (
        ${customerId},
        ${total},
        ${deliveryFee},
        ${orderType},
        ${orderType === "delivery" ? customer.street.trim() : null},
        ${orderType === "delivery" ? customer.houseNumber.trim() : null},
        ${orderType === "delivery" ? customer.zip.trim() : null},
        ${orderType === "delivery" ? customer.city.trim() : null},
        ${customer.note?.trim() || null},
        'pending',
        'unpaid'
      )
      RETURNING id
    `;

    orderId = orderRows[0].id;

    // Einzelne Bestellpositionen speichern
    for (const item of cart) {
      const product = productMap.get(
        String(item.productId)
      );

      await sql`
        INSERT INTO order_items (
          order_id,
          product_id,
          product_name,
          quantity,
          price_cents
        )
        VALUES (
          ${orderId},
          ${item.productId},
          ${product.name},
          ${item.quantity},
          ${Number(product.price_cents)}
        )
      `;
    }

    // Lieferkosten als eigene Position bei Stripe hinzufügen
    if (deliveryFee > 0) {
      lineItems.push({
        price_data: {
          currency: "eur",
          product_data: {
            name: "Lieferkosten"
          },
          unit_amount: deliveryFee
        },
        quantity: 1
      });
    }

    // Stripe Checkout erstellen
    const session = await stripe.checkout.sessions.create({
      mode: "payment",
      payment_method_types: ["card"],
      line_items: lineItems,

      metadata: {
        order_id: String(orderId)
      },

      client_reference_id: String(orderId),

      success_url:
        `${SITE_URL}/?success=true&session_id={CHECKOUT_SESSION_ID}`,

      cancel_url:
        `${SITE_URL}/?canceled=true`
    });

    // Stripe Session-ID in Neon speichern
    await sql`
      UPDATE orders
      SET stripe_session_id = ${session.id}
      WHERE id = ${orderId}
    `;

    return Response.json({
      success: true,
      checkoutUrl: session.url
    });

  } catch (error) {
    console.error("Checkout error:", error);

    // Fehlgeschlagene Bestellung markieren
    if (orderId !== null) {
      try {
        await sql`
          UPDATE orders
          SET status = 'checkout_failed'
          WHERE id = ${orderId}
            AND payment_status != 'paid'
        `;
      } catch (dbError) {
        console.error(
          "Order update error:",
          dbError
        );
      }
    }

    return Response.json(
      {
        error: "Checkout konnte nicht erstellt werden"
      },
      { status: 400 }
    );
  }
};
