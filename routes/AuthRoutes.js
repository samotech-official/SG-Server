import { Router } from "express";
import {
  checkUser,
  onboardUser,
  getAllUsers,
  generateToken,
  searchLanguages,
  getPopularLanguages,
} from "../controllers/AuthController.js";

const router = Router();

router.post("/check-user", checkUser);
router.post("/onboard-user", onboardUser);
router.get("/get-contacts", getAllUsers);
router.get("/languages/search", searchLanguages);
router.get("/languages/popular", getPopularLanguages);
router.get("/generate-token/:userId", generateToken);

export default router;
