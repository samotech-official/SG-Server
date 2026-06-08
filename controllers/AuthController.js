import getPrismaInstance from "../utils/PrismaClient.js";
import { generateToken04 } from "../utils/TokenGenerator.js";

export const checkUser = async (req, res, next) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.json({ message: "Email is required", status: false });
    }

    const prisma = getPrismaInstance();
    const user = await prisma.users.findUnique({
      where: { email },
      include: {
        language: true, // full Languages row (nameEnglish, nameNative, flagEmoji, rtl, etc.)
      },
    });

    if (!user) {
      return res.json({ message: "User not found", status: false });
    }

    return res.json({ message: "User found", status: true, data: user });
  } catch (error) {
    next(error);
  }
};

export const onboardUser = async (req, res, next) => {
  try {
    const {
      name,
      email,
      about,
      languageCode,
      image: profilePicture,
    } = req.body;

    if (!name || !email || !languageCode || !profilePicture) {
      return res.status(400).json({
        message: "Email, Name, Language and Image are required.",
        status: false,
      });
    }

    const prisma = getPrismaInstance();

    // Verify the language exists before connecting — gives a clear error if not
    const languageExists = await prisma.languages.findUnique({
      where: { code: languageCode },
    });
    if (!languageExists) {
      return res.status(400).json({
        message: `Language code "${languageCode}" is not supported.`,
        status: false,
      });
    }

    const user = await prisma.users.create({
      data: {
        email,
        name,
        about: about ?? "",
        profilePicture,
        language: {
          connect: { code: languageCode },
        },
      },
      include: {
        language: true, // return full language object to the client
      },
    });

    return res.status(201).json({
      message: "User onboarded successfully",
      status: true,
      user,
    });
  } catch (error) {
    // Prisma unique constraint error (duplicate email)
    if (error.code === "P2002") {
      return res.status(409).json({
        message: "An account with this email already exists.",
        status: false,
      });
    }
    next(error);
  }
};

export const getAllUsers = async (req, res, next) => {
  try {
    const prisma = getPrismaInstance();

    const users = await prisma.users.findMany({
      orderBy: { name: "asc" },
      select: {
        id: true,
        name: true,
        email: true,
        profilePicture: true,
        about: true,
        languageCode: true,
        language: {
          select: {
            code: true,
            nameEnglish: true,
            nameNative: true,
            flagEmoji: true,
            rtl: true,
            script: true,
            region: true,
          },
        },
        // surface aggregate counts useful on a contacts screen
        _count: {
          select: {
            memberships: true, // number of conversations the user is in
            pushSubscriptions: true, // number of registered devices
          },
        },
      },
    });

    // Group alphabetically by first letter of name
    const usersGroupedByInitialLetter = users.reduce((acc, user) => {
      const initial = user.name.charAt(0).toUpperCase();
      if (!acc[initial]) acc[initial] = [];
      acc[initial].push(user);
      return acc;
    }, {});

    return res.status(200).json({
      message: "Users retrieved successfully",
      status: true,
      users: usersGroupedByInitialLetter,
    });
  } catch (error) {
    next(error);
  }
};

export const searchLanguages = async (req, res, next) => {
  try {
    const prisma = getPrismaInstance();
    const query = (req.query.q || "").trim();
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(50, parseInt(req.query.limit) || 20);
    const skip = (page - 1) * limit;

    // Build a dynamic where clause — empty query returns all (paginated)
    const where = {
      isSupported: true,
      ...(query && {
        OR: [
          { nameEnglish: { contains: query, mode: "insensitive" } },
          { nameNative: { contains: query, mode: "insensitive" } },
          { code: { contains: query, mode: "insensitive" } },
          { region: { contains: query, mode: "insensitive" } },
        ],
      }),
    };

    // Run count + results in parallel — one round trip
    const [total, languages] = await Promise.all([
      prisma.languages.count({ where }),
      prisma.languages.findMany({
        where,
        orderBy: { nameEnglish: "asc" },
        skip,
        take: limit,
        select: {
          code: true,
          nameEnglish: true,
          nameNative: true,
          flagEmoji: true,
          rtl: true,
          script: true,
          region: true,
        },
      }),
    ]);

    return res.status(200).json({
      status: true,
      languages,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
        hasMore: skip + languages.length < total,
      },
    });
  } catch (error) {
    next(error);
  }
};

export const getPopularLanguages = async (req, res, next) => {
  try {
    const prisma = getPrismaInstance();
    const POPULAR_CODES = [
      "en",
      "zh",
      "hi",
      "es",
      "ar",
      "fr",
      "pt",
      "ru",
      "ja",
      "de",
      "ko",
      "it",
      "tr",
      "vi",
      "pl",
      "uk",
      "nl",
      "fa",
      "th",
      "sv",
      "el",
      "he",
      "cs",
      "ro",
      "hu",
      "id",
      "ms",
      "ta",
      "te",
      "bn",
      "ur",
      "pa",
      "gu",
      "mr",
      "kn",
      "ml",
      "si",
      "ne",
      "my",
      "km",
      "lo",
      "fil",
      "yo",
      "ig",
      "ha",
      "sw",
      "om",
      "am",
      "so",
      "zu",
      "ff",
      "ln",
    ];
    const languages = await prisma.languages.findMany({
      where: { code: { in: POPULAR_CODES }, isSupported: true },
      select: {
        code: true,
        nameEnglish: true,
        nameNative: true,
        flagEmoji: true,
        rtl: true,
        script: true,
        region: true,
      },
    });
    // Re-sort to match POPULAR_CODES order
    const sorted = POPULAR_CODES.map((c) =>
      languages.find((l) => l.code === c),
    ).filter(Boolean);
    return res.status(200).json({ status: true, languages: sorted });
  } catch (error) {
    next(error);
  }
};

export const generateToken = (req, res, next) => {
  try {
    const appId = parseInt(process.env.ZEGO_APP_ID);
    const serverSecret = process.env.ZEGO_APP_SECRET;
    const userId = req.params.userId;
    const effectiveTime = 3600;
    const payload = "";

    if (appId && serverSecret && userId) {
      const token = generateToken04(
        appId,
        userId,
        serverSecret,
        effectiveTime,
        payload,
      );
      return res.status(200).json({ token });
    }

    return res.status(400).json({
      message: "userId, appId and serverSecret are all required.",
      status: false,
    });
  } catch (error) {
    next(error);
  }
};
