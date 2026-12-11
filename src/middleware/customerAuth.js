import jwt from "jsonwebtoken";
import { eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { appCustomers } from "../db/schema.js";
import { ApiError } from "../utils/ApiError.js";
import { JWT_SECRET } from "./pharmacyAuth.js";

// Marks a JWT as belonging to an app customer (member)
export const CUSTOMER_TOKEN_SCOPE = "customer";
export const CUSTOMER_TOKEN_EXPIRES_IN = process.env.CUSTOMER_JWT_EXPIRES_IN || "60d";

export const signCustomerToken = (customer) =>
  jwt.sign({ id: customer.id, scope: CUSTOMER_TOKEN_SCOPE }, JWT_SECRET, { expiresIn: CUSTOMER_TOKEN_EXPIRES_IN });

/** Only an app customer (member) token; sets req.customer */
export const verifyCustomerToken = async (req, res, next) => {
  try {
    const header = req.headers.authorization || "";
    if (!header.startsWith("Bearer ")) throw ApiError.unauthorized("Please log in.");
    let decoded;
    try {
      decoded = jwt.verify(header.slice(7), JWT_SECRET);
    } catch (e) {
      throw ApiError.unauthorized(e.name === "TokenExpiredError" ? "Your login has expired. Please log in again." : "Please log in again.");
    }
    if (decoded?.scope !== CUSTOMER_TOKEN_SCOPE) throw ApiError.unauthorized("A customer login is required.");
    const [c] = await db.select().from(appCustomers).where(eq(appCustomers.id, String(decoded.id)));
    if (!c) throw ApiError.unauthorized("This account no longer exists.");
    if (!c.isActive) throw ApiError.forbidden("Your membership is not active. Please contact the pharmacy.");
    const { password, ...safe } = c;
    req.customer = safe;
    next();
  } catch (error) {
    next(error);
  }
};
