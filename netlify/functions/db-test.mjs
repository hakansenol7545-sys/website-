
import { neon } from "@neondatabase/serverless";

export default async () => {
  try {
    const sql = neon(process.env.DATABASE_URL);

    const result = await sql`SELECT NOW() AS time`;

    return Response.json({
      success: true,
      message: "Neon ist erfolgreich verbunden!",
      databaseTime: result[0].time
    });

  } catch (error) {
    console.error("Database error:", error);

    return Response.json({
      success: false,
      message: "Datenbankverbindung fehlgeschlagen"
    }, { status: 500 });
  }
};

