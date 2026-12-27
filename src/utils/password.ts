//here is where password is hashed
import bcrypt from "bcrypt";

const salt_round = 10;
export async function hashPassword(password: string) {
  return await bcrypt.hash(password, salt_round);
}
export async function comparePassword(
  password: string,
  hash: string,
): Promise<boolean> {
  return await bcrypt.compare(password, hash);
}
