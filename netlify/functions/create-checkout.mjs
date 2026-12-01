
import Stripe from "stripe";
import { neon } from "@neondatabase/serverless";

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);
const sql = neon(process.env.DATABASE_URL);

const SITE_URL = "https://www.hakansenol-webentwicklung.de";

export default async (request) => {
  if (request.method !== "POST") {
    return Response.json(
      { error: "Method not allowed" },
      { status: 405 }
    );
  }

  let orderId = null;

  try {
    const body = await request.json();
    const items = body.items;
    const customer = body.customer;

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

    if (
      !customer ||
      typeof customer.name !== "string" ||
      !customer.name.trim() ||
      typeof customer.phone !== "string" ||
      !customer.phone.trim()
    ) {
      return Response.json(
        { error: "Name und Telefonnummer sind erforderlich" },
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
      ["street", "houseNumber", "zip", "city"].some(
        (field) =>
          typeof customer[field] !== "string" ||
          !customer[field].trim()
      )
    ) {
      return Response.json(
        { error: "Bitte vollständige Lieferadresse eingeben" },
        { status: 400 }
      );
    }

    // Warenkorb validieren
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

      cartMap.set(
        productId,
        (cartMap.get(productId) || 0) + quantity
      );
    }

    const cart = [...cartMap.entries()].map(
      ([productId, quantity]) => ({
        productId,
        quantity
      })
    );

    if (cart.some((item) => item.quantity > 99)) {
      return Response.json(
        { error: "Zu große Produktmenge" },
        { status: 400 }
      );
    }

    // Produkte aus Neon laden
    const ids = cart.map((item) => item.productId);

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

    const orderProducts = cart.map((item) => {
      const product = productMap.get(
        String(item.productId)
      );

      if (!product) {
        throw new Error(
          "Produkt nicht gefunden oder nicht verfügbar"
        );
      }

      if (item.quantity > Number(product.stock)) {
        throw new Error(
          `Nicht genügend Lagerbestand für ${product.name}`
        );
      }

      const price = Number(product.price_cents);

      if (
        !Number.isSafeInteger(price) ||
        price < 0
      ) {
        throw new Error("Ungültiger Produktpreis");
      }

      subtotal += price * item.quantity;

      return {
        productId: product.id,
        name: product.name,
        price,
        quantity: item.quantity,
        description: product.description
      };
    });

    // Lieferkosten serverseitig berechnen
    const deliveryFee =
      orderType === "delivery" && subtotal < 3000
        ? 250
        : 0;

    const total = subtotal + deliveryFee;

    if (!Number.isSafeInteger(total)) {
      throw new Error("Ungültiger Gesamtbetrag");
    }

    // Kundennamen aufteilen
    const nameParts = customer.name.trim().split(/\s+/);
    const firstName = nameParts.shift() || "";
    const lastName = nameParts.join(" ");

    // Kunden in Neon speichern
    const customers = await sql`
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

    const customerId = customers[0].id;

    // Bestellung in Neon speichern
    const orders = await sql`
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
        ${customer.note || ""},
        'pending',
        'unpaid'
      )
      RETURNING id
    `;

    orderId = orders[0].id;

    // Einzelne Produkte der Bestellung speichern
    for (const item of orderProducts) {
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
          ${item.name},
          ${item.quantity},
          ${item.price}
        )
      `;
    }

    // Stripe-Produkte erstellen
    const lineItems = orderProducts.map((item) => ({
      price_data: {
        currency: "eur",
        product_data: {
          name: item.name,
          ...(item.description
            ? { description: item.description }
            : {})
        },
        unit_amount: item.price
      },
      quantity: item.quantity
    }));

    // Lieferkosten auch bei Stripe anzeigen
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
      line_items: lineItems,

      client_reference_id: String(orderId),

      metadata: {
        order_id: String(orderId)
      },

      success_url:
        `${SITE_URL}/?success=true&session_id={CHECKOUT_SESSION_ID}`,

      cancel_url:
        `${SITE_URL}/?canceled=true`
    });

    // Stripe Session mit Bestellung verknüpfen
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

    if (orderId !== null) {
      try {
        await sql`
          UPDATE orders
          SET status = 'checkout_failed'
          WHERE id = ${orderId}
        `;
      } catch (updateError) {
        console.error("Order update error:", updateError);
      }
    }

    return Response.json(
      { error: error.message || "Checkout konnte nicht erstellt werden" },
      { status: 400 }
    );
  }
};
