(() => {
  "use strict";

  const CURRENCY_CONFIG = {
    PHP: { code: "PHP", symbol: "₱", label: "PHP ₱", flag: "🇵🇭", rateFromPhp: 1 },
    USD: { code: "USD", symbol: "$", label: "USD $", flag: "🇺🇸", rateFromPhp: 0.017 },
  };

  const KYC_TIERS = {
    UNVERIFIED: {
      tier: "UNVERIFIED",
      label: "Unverified Tier",
      perTxCapCentavos: 1_000_000,
      dailyOutCapCentavos: 1_000_000,
    },
    VERIFIED: {
      tier: "VERIFIED",
      label: "Verified Tier",
      perTxCapCentavos: 5_000_000,
      dailyOutCapCentavos: 10_000_000,
    },
  };

  const STORAGE_KEY = "pesovault_sandbox_state_v1";

  function sanitizeText(input, maxLen = 120) {
    if (typeof input !== "string") return "";
    return input.replace(/[<>]/g, "").replace(/\s+/g, " ").trim().slice(0, maxLen);
  }

  function getTierLimits(kycStatus) {
    return kycStatus === "VERIFIED" ? KYC_TIERS.VERIFIED : KYC_TIERS.UNVERIFIED;
  }

  function parseMajorToCentavos(rawInput, currencyCode = "PHP") {
    if (typeof rawInput === "number") {
      if (!Number.isFinite(rawInput)) return null;
      rawInput = String(rawInput);
    }
    if (typeof rawInput !== "string") return null;

    const cleaned = rawInput.replace(/[₱$,\s]/g, "").trim();
    if (!cleaned || !/^\d+(\.\d{1,2})?$/.test(cleaned)) return null;

    const [wholePart, fracPart = ""] = cleaned.split(".");
    const paddedFrac = (fracPart + "00").slice(0, 2);
    let centavos = Number(wholePart) * 100 + Number(paddedFrac);
    if (!Number.isSafeInteger(centavos)) return null;

    if (currencyCode === "USD") {
      centavos = Math.round(centavos / CURRENCY_CONFIG.USD.rateFromPhp);
    }
    return centavos;
  }

  function formatCentavos(centavos, currencyCode = "PHP", options = {}) {
    const safeCentavos = Number.isFinite(centavos) ? Math.round(centavos) : 0;
    const cfg = CURRENCY_CONFIG[currencyCode] || CURRENCY_CONFIG.PHP;

    const converted =
      currencyCode === "USD" ? (safeCentavos / 100) * cfg.rateFromPhp : safeCentavos / 100;
    const formatted = converted.toLocaleString("en-US", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });

    const absConverted =
      currencyCode === "USD"
        ? (Math.abs(safeCentavos / 100) * cfg.rateFromPhp).toLocaleString("en-US", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          })
        : (Math.abs(safeCentavos) / 100).toLocaleString("en-US", {
            minimumFractionDigits: 2,
            maximumFractionDigits: 2,
          });

    if (options.signed) {
      const sign = safeCentavos > 0 ? "+" : safeCentavos < 0 ? "-" : "";
      return `${sign}${cfg.symbol}${absConverted}`;
    }
    return `${safeCentavos < 0 ? "-" : ""}${cfg.symbol}${formatted}`;
  }

  function calculateCashInBreakdown(amountCentavos, channel) {
    let feeCentavos = 1000;
    let channelLabel = "Linked Bank (InstaPay)";
    if (channel === "instapay_bank") {
      feeCentavos = 1000;
      channelLabel = "Linked Bank (InstaPay)";
    } else if (channel === "debit_card") {
      feeCentavos = Math.max(1500, Math.round(amountCentavos * 0.015));
      channelLabel = "Debit / Credit Card (1.5%)";
    } else if (channel === "otc_partner") {
      feeCentavos = 2000;
      channelLabel = "OTC Partner (7-Eleven / Cebuana)";
    }
    return {
      amountCentavos,
      feeCentavos,
      netCreditedCentavos: amountCentavos,
      totalChargedCentavos: amountCentavos + feeCentavos,
      channelLabel,
    };
  }

  function calculateCashOutBreakdown(amountCentavos, channel) {
    let feeCentavos = 1500;
    let channelLabel = "Bank Transfer (InstaPay)";
    let initialStatus = "COMPLETED";
    let etaText = "Instant (Completed)";

    if (channel === "bank_instapay") {
      feeCentavos = 1500;
      channelLabel = "Bank Transfer (InstaPay)";
      initialStatus = "COMPLETED";
      etaText = "Instant (Completed)";
    } else if (channel === "bank_pesonet") {
      feeCentavos = 1000;
      channelLabel = "Bank Batch (PESONet)";
      initialStatus = "PENDING";
      etaText = "Pending Batch Clearing";
    } else if (channel === "remittance_otc") {
      feeCentavos = 2500;
      channelLabel = "Remittance Pickup";
      initialStatus = "PENDING";
      etaText = "Pending Partner Verification";
    }

    return {
      amountCentavos,
      feeCentavos,
      totalDeductedCentavos: amountCentavos + feeCentavos,
      channelLabel,
      initialStatus,
      etaText,
    };
  }

  function validateOutgoingAmount({
    rawAmount,
    currencyCode,
    availableBalanceCentavos,
    dailyOutgoingUsedCentavos,
    kycStatus,
    extraFeeCentavos = 0,
  }) {
    const amountCentavos = parseMajorToCentavos(rawAmount, currencyCode);
    if (amountCentavos === null) {
      return { ok: false, message: "Enter a valid numeric amount (up to 2 decimal places)." };
    }
    if (amountCentavos <= 0) {
      return { ok: false, message: "Amount must be greater than zero." };
    }

    const limits = getTierLimits(kycStatus);
    if (amountCentavos > limits.perTxCapCentavos) {
      return {
        ok: false,
        message: `Exceeds ${limits.label} single-transaction limit (${(limits.perTxCapCentavos / 100).toLocaleString()} PHP).`,
      };
    }

    if (dailyOutgoingUsedCentavos + amountCentavos > limits.dailyOutCapCentavos) {
      const remaining = Math.max(0, limits.dailyOutCapCentavos - dailyOutgoingUsedCentavos);
      return {
        ok: false,
        message: `Exceeds remaining daily outgoing limit (${(remaining / 100).toLocaleString()} PHP left today).`,
      };
    }

    if (amountCentavos + extraFeeCentavos > availableBalanceCentavos) {
      return {
        ok: false,
        message: "Insufficient available balance to cover amount and applicable fees.",
      };
    }

    return { ok: true, amountCentavos };
  }

  function validateCashInAmount({ rawAmount, currencyCode }) {
    const amountCentavos = parseMajorToCentavos(rawAmount, currencyCode);
    if (amountCentavos === null) {
      return { ok: false, message: "Enter a valid numeric top-up amount (up to 2 decimal places)." };
    }
    if (amountCentavos < 5000) {
      return { ok: false, message: "Minimum Cash-In top-up is ₱50.00." };
    }
    if (amountCentavos > 25_000_000) {
      return { ok: false, message: "Maximum single top-up is ₱250,000.00." };
    }
    return { ok: true, amountCentavos };
  }

  function hashSecret(secret) {
    let h = 2166136261;
    const str = String(secret);
    for (let i = 0; i < str.length; i += 1) {
      h ^= str.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `fnv1a_${(h >>> 0).toString(16)}`;
  }

  function generateWalletId(seedStr) {
    let sum = 104729;
    for (let i = 0; i < seedStr.length; i += 1) {
      sum = (sum * 31 + seedStr.charCodeAt(i)) % 899999;
    }
    return `PV-${100000 + sum}`;
  }

  function generateRefId(prefix = "TXN") {
    const rand = Math.floor(100000 + Math.random() * 900000);
    const stamp = Date.now().toString(36).toUpperCase().slice(-4);
    return `${prefix}-${stamp}${rand}`;
  }

  function createSeedState() {
    const now = Date.now();
    const day = 86_400_000;

    const maria = {
      uid: "usr_maria_demo",
      walletId: "PV-849201",
      fullName: "Maria Santos",
      email: "maria@pesovault.ph",
      handle: "@maria.santos",
      avatarClass: "avatar-emerald",
      kycStatus: "UNVERIFIED",
      passwordHash: hashSecret("DemoPass123!"),
      pinHash: hashSecret("1234"),
      balanceCentavos: 4_825_000,
      pendingHoldCentavos: 0,
      createdAt: now - 14 * day,
    };

    const liam = {
      uid: "usr_liam_seed",
      walletId: "PV-510492",
      fullName: "Liam Reyes",
      email: "liam@pesovault.ph",
      handle: "@liam.reyes",
      avatarClass: "avatar-indigo",
      kycStatus: "VERIFIED",
      passwordHash: hashSecret("LiamPass123!"),
      pinHash: hashSecret("5678"),
      balanceCentavos: 1_940_000,
      pendingHoldCentavos: 0,
      createdAt: now - 20 * day,
    };

    const sofia = {
      uid: "usr_sofia_seed",
      walletId: "PV-302918",
      fullName: "Sofia Mendoza",
      email: "sofia@pesovault.ph",
      handle: "@sofia.m",
      avatarClass: "avatar-amber",
      kycStatus: "VERIFIED",
      passwordHash: hashSecret("SofiaPass123!"),
      pinHash: hashSecret("2468"),
      balanceCentavos: 3_120_000,
      pendingHoldCentavos: 0,
      createdAt: now - 10 * day,
    };

    const transactions = [
      {
        id: "TXN-SEED01",
        ownerUid: maria.uid,
        type: "CASH_IN",
        direction: "IN",
        status: "COMPLETED",
        amountCentavos: 5_000_000,
        feeCentavos: 1000,
        netEffectCentavos: 5_000_000,
        counterpartyName: "Linked Bank (InstaPay)",
        counterpartyWalletId: "BANK-INSTAPAY",
        channel: "instapay_bank",
        note: "Initial salary top-up",
        timestamp: now - 4 * day,
        balanceAfterCentavos: 5_000_000,
      },
      {
        id: "TXN-SEED02",
        ownerUid: maria.uid,
        type: "RECEIVE",
        direction: "IN",
        status: "COMPLETED",
        amountCentavos: 125_000,
        feeCentavos: 0,
        netEffectCentavos: 125_000,
        counterpartyName: "Liam Reyes (@liam.reyes)",
        counterpartyWalletId: liam.walletId,
        channel: "p2p",
        note: "Shared studio rental",
        timestamp: now - 2 * day,
        balanceAfterCentavos: 5_125_000,
      },
      {
        id: "TXN-SEED03",
        ownerUid: maria.uid,
        type: "SEND",
        direction: "OUT",
        status: "COMPLETED",
        amountCentavos: 300_000,
        feeCentavos: 0,
        netEffectCentavos: -300_000,
        counterpartyName: "Sofia Mendoza (@sofia.m)",
        counterpartyWalletId: sofia.walletId,
        channel: "p2p",
        note: "Coffee & team lunch",
        timestamp: now - 1 * day,
        balanceAfterCentavos: 4_825_000,
      },
    ];

    return {
      users: { [maria.uid]: maria, [liam.uid]: liam, [sofia.uid]: sofia },
      transactions,
      sessionUid: null,
    };
  }

  class LedgerService {
    constructor() {
      this.state = this._loadState();
    }

    _loadState() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && parsed.users && Array.isArray(parsed.transactions)) return parsed;
        }
      } catch (err) {
        console.warn("Failed reading local storage; seeding fresh state:", err);
      }
      const fresh = createSeedState();
      this._saveState(fresh);
      return fresh;
    }

    _saveState(nextState = this.state) {
      this.state = nextState;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(nextState));
      } catch (err) {
        console.warn("Unable to persist state to localStorage:", err);
      }
    }

    resetDemo() {
      const fresh = createSeedState();
      this._saveState(fresh);
      return fresh;
    }

    getActiveUser() {
      if (!this.state.sessionUid) return null;
      return this.state.users[this.state.sessionUid] || null;
    }

    loginDemo() {
      if (!this.state.users["usr_maria_demo"]) this.resetDemo();
      this.state.sessionUid = "usr_maria_demo";
      this._saveState();
      return this.getActiveUser();
    }

    login({ identifier, password }) {
      const cleanId = sanitizeText(identifier, 120).toLowerCase();
      if (!cleanId || !password) {
        throw new Error("Please enter both your email/Wallet ID and password.");
      }
      const matched = Object.values(this.state.users).find(
        (u) =>
          u.email.toLowerCase() === cleanId ||
          u.walletId.toLowerCase() === cleanId ||
          u.handle.toLowerCase() === cleanId
      );
      if (!matched || matched.passwordHash !== hashSecret(password)) {
        throw new Error("Invalid credentials. Check your email/Wallet ID and password.");
      }
      this.state.sessionUid = matched.uid;
      this._saveState();
      return matched;
    }

    register({ fullName, email, handle, password, pin }) {
      const cleanName = sanitizeText(fullName, 80);
      const cleanEmail = sanitizeText(email, 120).toLowerCase();
      let cleanHandle = sanitizeText(handle, 60);
      if (cleanHandle && !cleanHandle.startsWith("@") && !/^[+\d]/.test(cleanHandle)) {
        cleanHandle = `@${cleanHandle}`;
      }
      if (!cleanName || cleanName.length < 2) throw new Error("Full name must be at least 2 characters.");
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) throw new Error("Please enter a valid email address.");
      if (!cleanHandle) throw new Error("Please enter a contact handle or mobile number.");
      if (typeof password !== "string" || password.length < 6) throw new Error("Password must be at least 6 characters.");
      if (!/^\d{4,6}$/.test(String(pin || "").trim())) throw new Error("Transaction PIN must be 4 to 6 digits.");

      const exists = Object.values(this.state.users).some((u) => u.email.toLowerCase() === cleanEmail);
      if (exists) throw new Error("An account with this email already exists.");

      const uid = `usr_${Date.now().toString(36)}_${Math.floor(Math.random() * 1000)}`;
      const walletId = generateWalletId(cleanEmail + uid);

      const newUser = {
        uid,
        walletId,
        fullName: cleanName,
        email: cleanEmail,
        handle: cleanHandle,
        avatarClass: "avatar-emerald",
        kycStatus: "UNVERIFIED",
        passwordHash: hashSecret(password),
        pinHash: hashSecret(String(pin).trim()),
        balanceCentavos: 1_500_000,
        pendingHoldCentavos: 0,
        createdAt: Date.now(),
      };

      const welcomeTx = {
        id: generateRefId("TXN"),
        ownerUid: uid,
        type: "CASH_IN",
        direction: "IN",
        status: "COMPLETED",
        amountCentavos: 1_500_000,
        feeCentavos: 0,
        netEffectCentavos: 1_500_000,
        counterpartyName: "PesoVault Starter Grant",
        counterpartyWalletId: "SYSTEM-WELCOME",
        channel: "promo_credit",
        note: "Welcome wallet balance",
        timestamp: Date.now(),
        balanceAfterCentavos: 1_500_000,
      };

      this.state.users[uid] = newUser;
      this.state.transactions.unshift(welcomeTx);
      this.state.sessionUid = uid;
      this._saveState();
      return newUser;
    }

    logout() {
      this.state.sessionUid = null;
      this._saveState();
    }

    verifyPin(uid, pin) {
      const user = this.state.users[uid];
      return Boolean(user && user.pinHash === hashSecret(String(pin || "").trim()));
    }

    updateProfile(uid, { fullName, handle, avatarClass, newPin }) {
      const user = this.state.users[uid];
      if (!user) throw new Error("User session not found.");
      const cleanName = sanitizeText(fullName, 80);
      let cleanHandle = sanitizeText(handle, 60);
      if (cleanHandle && !cleanHandle.startsWith("@") && !/^[+\d]/.test(cleanHandle)) {
        cleanHandle = `@${cleanHandle}`;
      }
      if (cleanName.length < 2) throw new Error("Display name must be at least 2 characters.");
      if (!cleanHandle) throw new Error("Contact handle cannot be empty.");

      user.fullName = cleanName;
      user.handle = cleanHandle;
      if (avatarClass) user.avatarClass = sanitizeText(avatarClass, 32);
      if (newPin && String(newPin).trim().length > 0) {
        if (!/^\d{4,6}$/.test(String(newPin).trim())) throw new Error("New PIN must be 4 to 6 digits.");
        user.pinHash = hashSecret(String(newPin).trim());
      }
      this._saveState();
      return user;
    }

    upgradeKycTier(uid) {
      const user = this.state.users[uid];
      if (!user) throw new Error("User session not found.");
      user.kycStatus = "VERIFIED";
      this._saveState();
      return user;
    }

    findRecipient(query, currentUid) {
      const q = sanitizeText(query, 120).toLowerCase();
      if (!q) return null;
      const candidates = Object.values(this.state.users).filter((u) => u.uid !== currentUid);
      return (
        candidates.find(
          (u) =>
            u.walletId.toLowerCase() === q ||
            u.email.toLowerCase() === q ||
            u.handle.toLowerCase() === q ||
            u.fullName.toLowerCase().includes(q)
        ) || null
      );
    }

    listSuggestedRecipients(currentUid) {
      return Object.values(this.state.users).filter((u) => u.uid !== currentUid);
    }

    getDailyOutgoingUsedCentavos(uid) {
      const startOfToday = new Date();
      startOfToday.setHours(0, 0, 0, 0);
      const cutoff = startOfToday.getTime();
      return this.state.transactions
        .filter(
          (tx) =>
            tx.ownerUid === uid &&
            tx.direction === "OUT" &&
            tx.status !== "FAILED" &&
            tx.timestamp >= cutoff
        )
        .reduce((sum, tx) => sum + tx.amountCentavos, 0);
    }

    getUserTransactions(uid) {
      return this.state.transactions
        .filter((tx) => tx.ownerUid === uid)
        .sort((a, b) => b.timestamp - a.timestamp);
    }

    executeP2PTransfer({ senderUid, recipientQuery, amountCentavos, note }) {
      const sender = this.state.users[senderUid];
      if (!sender) throw new Error("Sender session invalid.");
      const recipient = this.findRecipient(recipientQuery, senderUid);
      if (!recipient) throw new Error("Recipient not found.");
      if (recipient.uid === sender.uid) throw new Error("Cannot send funds to your own wallet.");
      if (!Number.isInteger(amountCentavos) || amountCentavos <= 0) throw new Error("Invalid transfer amount.");
      if (sender.balanceCentavos < amountCentavos) throw new Error("Insufficient balance for transfer.");

      const now = Date.now();
      const cleanNote = sanitizeText(note, 80);
      sender.balanceCentavos -= amountCentavos;
      recipient.balanceCentavos += amountCentavos;

      const senderTx = {
        id: generateRefId("TXN"),
        ownerUid: sender.uid,
        type: "SEND",
        direction: "OUT",
        status: "COMPLETED",
        amountCentavos,
        feeCentavos: 0,
        netEffectCentavos: -amountCentavos,
        counterpartyName: `${recipient.fullName} (${recipient.handle})`,
        counterpartyWalletId: recipient.walletId,
        channel: "p2p",
        note: cleanNote,
        timestamp: now,
        balanceAfterCentavos: sender.balanceCentavos,
      };

      const recipientTx = {
        id: generateRefId("TXN"),
        ownerUid: recipient.uid,
        type: "RECEIVE",
        direction: "IN",
        status: "COMPLETED",
        amountCentavos,
        feeCentavos: 0,
        netEffectCentavos: amountCentavos,
        counterpartyName: `${sender.fullName} (${sender.handle})`,
        counterpartyWalletId: sender.walletId,
        channel: "p2p",
        note: cleanNote,
        timestamp: now,
        balanceAfterCentavos: recipient.balanceCentavos,
      };

      this.state.transactions.unshift(senderTx, recipientTx);
      this._saveState();
      return senderTx;
    }

    executeCashIn({ uid, channel, accountRef, amountCentavos }) {
      const user = this.state.users[uid];
      if (!user) throw new Error("User session invalid.");
      const breakdown = calculateCashInBreakdown(amountCentavos, channel);
      const cleanRef = sanitizeText(accountRef, 80) || breakdown.channelLabel;
      user.balanceCentavos += breakdown.netCreditedCentavos;

      const tx = {
        id: generateRefId("TXN"),
        ownerUid: user.uid,
        type: "CASH_IN",
        direction: "IN",
        status: "COMPLETED",
        amountCentavos: breakdown.amountCentavos,
        feeCentavos: breakdown.feeCentavos,
        netEffectCentavos: breakdown.netCreditedCentavos,
        counterpartyName: `${breakdown.channelLabel} • ${cleanRef}`,
        counterpartyWalletId: channel.toUpperCase(),
        channel,
        note: `Top-up via ${cleanRef}`,
        timestamp: Date.now(),
        balanceAfterCentavos: user.balanceCentavos,
      };

      this.state.transactions.unshift(tx);
      this._saveState();
      return tx;
    }

    executeCashOut({ uid, channel, destination, amountCentavos }) {
      const user = this.state.users[uid];
      if (!user) throw new Error("User session invalid.");
      const breakdown = calculateCashOutBreakdown(amountCentavos, channel);
      if (user.balanceCentavos < breakdown.totalDeductedCentavos) {
        throw new Error("Insufficient balance to cover withdrawal and fee.");
      }

      const cleanDest = sanitizeText(destination, 80) || breakdown.channelLabel;
      user.balanceCentavos -= breakdown.totalDeductedCentavos;
      if (breakdown.initialStatus === "PENDING") {
        user.pendingHoldCentavos = (user.pendingHoldCentavos || 0) + breakdown.totalDeductedCentavos;
      }

      const tx = {
        id: generateRefId("TXN"),
        ownerUid: user.uid,
        type: "CASH_OUT",
        direction: "OUT",
        status: breakdown.initialStatus,
        amountCentavos: breakdown.amountCentavos,
        feeCentavos: breakdown.feeCentavos,
        netEffectCentavos: -breakdown.totalDeductedCentavos,
        counterpartyName: `${breakdown.channelLabel} • ${cleanDest}`,
        counterpartyWalletId: channel.toUpperCase(),
        channel,
        note: `Withdrawal to ${cleanDest}`,
        timestamp: Date.now(),
        balanceAfterCentavos: user.balanceCentavos,
      };

      this.state.transactions.unshift(tx);
      this._saveState();
      return tx;
    }

    settlePendingTransaction(uid, txId) {
      const user = this.state.users[uid];
      const tx = this.state.transactions.find((t) => t.id === txId && t.ownerUid === uid);
      if (!user || !tx || tx.status !== "PENDING") throw new Error("Pending transaction not found.");
      tx.status = "COMPLETED";
      tx.settledAt = Date.now();
      user.pendingHoldCentavos = Math.max(
        0,
        (user.pendingHoldCentavos || 0) - Math.abs(tx.netEffectCentavos)
      );
      this._saveState();
      return tx;
    }
  }

  function buildPaymentQrSvg(payloadText) {
    const size = 21;
    const modules = Array.from({ length: size }, () => Array(size).fill(false));

    const drawFinder = (r0, c0) => {
      for (let r = -1; r <= 7; r += 1) {
        for (let c = -1; c <= 7; c += 1) {
          const rr = r0 + r;
          const cc = c0 + c;
          if (rr < 0 || rr >= size || cc < 0 || cc >= size) continue;
          const onOuter = r === 0 || r === 6 || c === 0 || c === 6;
          const onInner = r >= 2 && r <= 4 && c >= 2 && c <= 4;
          modules[rr][cc] = onOuter || onInner;
        }
      }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    for (let i = 8; i < size - 8; i += 1) {
      modules[6][i] = i % 2 === 0;
      modules[i][6] = i % 2 === 0;
    }

    let seed = 2166136261;
    for (let i = 0; i < payloadText.length; i += 1) {
      seed ^= payloadText.charCodeAt(i);
      seed = Math.imul(seed, 16777619);
    }

    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        const inTopLeft = r < 8 && c < 8;
        const inTopRight = r < 8 && c >= size - 8;
        const inBottomLeft = r >= size - 8 && c < 8;
        const onTiming = r === 6 || c === 6;
        if (inTopLeft || inTopRight || inBottomLeft || onTiming) continue;
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        modules[r][c] = (seed >>> 24) % 2 === 0;
      }
    }

    const rects = [];
    for (let r = 0; r < size; r += 1) {
      for (let c = 0; c < size; c += 1) {
        if (modules[r][c]) {
          rects.push(`<rect x="${c}" y="${r}" width="1" height="1" fill="#0f172a"/>`);
        }
      }
    }

    return `<svg viewBox="0 0 ${size} ${size}" width="172" height="172" shape-rendering="crispEdges" role="img" aria-label="Payment QR Code">${rects.join("")}</svg>`;
  }

  function showToast(message, durationMs = 2800) {
    const container = document.getElementById("toastContainer");
    if (!container) return;
    const toast = document.createElement("div");
    toast.className = "toast";
    toast.setAttribute("role", "status");
    toast.textContent = message;
    container.appendChild(toast);
    window.setTimeout(() => {
      toast.style.opacity = "0";
      toast.style.transition = "opacity 0.2s ease";
      window.setTimeout(() => toast.remove(), 220);
    }, durationMs);
  }

  const ledger = new LedgerService();
  const uiState = {
    currency: "PHP",
    balanceHidden: false,
    pendingPinAction: null,
    pinAttempts: 0,
    pinLockedUntil: 0,
    reviewedTransfer: null,
    reviewedCashOut: null,
    activeReceiptTxId: null,
  };

  const $ = (id) => document.getElementById(id);

  function getInitials(name = "PV") {
    return (
      name
        .trim()
        .split(/\s+/)
        .slice(0, 2)
        .map((part) => part[0]?.toUpperCase() || "")
        .join("") || "PV"
    );
  }

  function fmtMoney(centavos, opts = {}) {
    return formatCentavos(centavos, uiState.currency, opts);
  }

  function formatTimestamp(ts) {
    return new Date(ts).toLocaleString("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function syncCurrencyLabels() {
    const cfg = CURRENCY_CONFIG[uiState.currency];
    $("currencyFlag").textContent = cfg.flag;
    $("currencyCode").textContent = cfg.label;
    document.querySelectorAll(".active-currency-label").forEach((el) => {
      el.textContent = cfg.label;
    });
  }

  function setAuthAlert(msg = "") {
    const el = $("authAlert");
    if (!msg) {
      el.classList.add("hidden");
      el.textContent = "";
      return;
    }
    el.textContent = msg;
    el.classList.remove("hidden");
  }

  function switchAuthTab(mode) {
    const isLogin = mode === "login";
    $("tabLogin").classList.toggle("active", isLogin);
    $("tabLogin").setAttribute("aria-selected", String(isLogin));
    $("tabRegister").classList.toggle("active", !isLogin);
    $("tabRegister").setAttribute("aria-selected", String(!isLogin));
    $("loginForm").classList.toggle("hidden", !isLogin);
    $("registerForm").classList.toggle("hidden", isLogin);
    setAuthAlert("");
  }

  function switchNav(navKey) {
    document.querySelectorAll(".nav-pill").forEach((btn) => {
      const active = btn.dataset.nav === navKey;
      btn.classList.toggle("active", active);
      if (active) btn.setAttribute("aria-current", "page");
      else btn.removeAttribute("aria-current");
    });
    ["dashboard", "send", "cash", "receive", "history", "profile"].forEach((key) => {
      $(`view-${key}`).classList.toggle("hidden", key !== navKey);
    });
  }

  function renderTxRow(tx) {
    const isIn = tx.direction === "IN";
    const sign = isIn ? "+" : "-";
    const pillClass =
      tx.status === "COMPLETED" ? "pill-emerald" : tx.status === "PENDING" ? "pill-amber" : "pill-rose";

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tx-item";
    btn.setAttribute("aria-label", `View receipt for ${tx.type} ${tx.id}`);
    btn.innerHTML = `
      <div class="tx-left">
        <span class="tx-badge ${isIn ? "tx-badge-in" : "tx-badge-out"}" aria-hidden="true">${isIn ? "↓" : "↑"}</span>
        <div class="tx-meta">
          <div class="tx-title">${sanitizeText(tx.counterpartyName, 60)}</div>
          <div class="tx-sub">
            <span>${tx.type.replace("_", " ")}</span>
            <span>•</span>
            <span>${formatTimestamp(tx.timestamp)}</span>
            <span class="pill ${pillClass}">${tx.status}</span>
          </div>
        </div>
      </div>
      <div class="tx-right">
        <div class="tx-amount tabular-nums ${isIn ? "tx-amount-pos" : "tx-amount-neg"}">${sign}${fmtMoney(tx.amountCentavos)}</div>
        <div class="meta-caption">${tx.id}</div>
      </div>
    `;
    btn.addEventListener("click", () => openReceiptModal(tx.id));
    return btn;
  }

  function renderDashboard(user) {
    $("dashboardBalance").textContent = uiState.balanceHidden ? "••••••" : fmtMoney(user.balanceCentavos);
    $("eyeIcon").textContent = uiState.balanceHidden ? "🙈" : "👁️";
    $("dashboardWalletId").textContent = user.walletId;

    const isVerified = user.kycStatus === "VERIFIED";
    $("dashboardKycBadge").textContent = isVerified ? "Verified Tier" : "Unverified Tier";
    $("dashboardKycBadge").className = `pill ${isVerified ? "pill-emerald" : "pill-amber"}`;
    $("dashboardHoldInfo").textContent = `Pending holds: ${fmtMoney(user.pendingHoldCentavos || 0)}`;

    const limits = getTierLimits(user.kycStatus);
    const dailyUsed = ledger.getDailyOutgoingUsedCentavos(user.uid);
    const pct = Math.min(100, Math.round((dailyUsed / limits.dailyOutCapCentavos) * 100));
    $("dailyLimitText").textContent = `${fmtMoney(dailyUsed)} / ${fmtMoney(limits.dailyOutCapCentavos)}`;
    $("dailyLimitFill").style.width = `${pct}%`;
    $("dailyLimitBar").setAttribute("aria-valuenow", String(pct));

    const recent = ledger.getUserTransactions(user.uid).slice(0, 4);
    const container = $("recentActivityList");
    container.innerHTML = "";
    if (recent.length === 0) {
      container.innerHTML = `<div class="empty-state">No transactions yet. Use Quick Actions to top up or send money.</div>`;
      return;
    }
    recent.forEach((tx) => container.appendChild(renderTxRow(tx)));
  }

  function handleRecipientLookup() {
    const user = ledger.getActiveUser();
    if (!user) return null;
    const match = ledger.findRecipient($("recipientQuery").value, user.uid);
    const card = $("recipientPreviewCard");

    if (!match) {
      card.classList.remove("hidden");
      card.innerHTML = `<span class="field-error">No matching recipient found for "${sanitizeText($("recipientQuery").value, 40)}". Try Wallet ID, email, or handle.</span>`;
      return null;
    }

    card.classList.remove("hidden");
    card.innerHTML = `
      <div class="summary-row"><dt>Recipient Name</dt><dd>${sanitizeText(match.fullName)}</dd></div>
      <div class="summary-row"><dt>Wallet ID &amp; Handle</dt><dd><code>${match.walletId}</code> • ${sanitizeText(match.handle)}</dd></div>
      <div class="summary-row"><dt>Verification Status</dt><dd><span class="pill ${match.kycStatus === "VERIFIED" ? "pill-emerald" : "pill-amber"}">${match.kycStatus}</span></dd></div>
    `;
    return match;
  }

  function renderSendTab(user) {
    const limits = getTierLimits(user.kycStatus);
    $("sendAvailableHint").textContent = `Available: ${fmtMoney(user.balanceCentavos)}`;
    $("sendPerTxHint").textContent = `Max / txn: ${fmtMoney(limits.perTxCapCentavos)}`;

    const row = $("quickContactsRow");
    row.innerHTML = "";
    ledger.listSuggestedRecipients(user.uid).forEach((c) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "contact-chip";
      chip.textContent = `${c.fullName} (${c.handle})`;
      chip.addEventListener("click", () => {
        $("recipientQuery").value = c.walletId;
        handleRecipientLookup();
      });
      row.appendChild(chip);
    });
  }

  function switchCashMode(mode) {
    const isIn = mode === "cash_in";
    $("modeCashInBtn").classList.toggle("active", isIn);
    $("modeCashInBtn").setAttribute("aria-selected", String(isIn));
    $("modeCashOutBtn").classList.toggle("active", !isIn);
    $("modeCashOutBtn").setAttribute("aria-selected", String(!isIn));
    $("cashInForm").classList.toggle("hidden", !isIn);
    $("cashOutForm").classList.toggle("hidden", isIn);
    $("cashOutReviewPanel").classList.add("hidden");
    $("cashAlert").classList.add("hidden");
    updateCashBreakdowns();
  }

  function updateCashBreakdowns() {
    const user = ledger.getActiveUser();
    if (!user) return;
    const inParsed = parseMajorToCentavos($("cashInAmount").value || "0", uiState.currency) || 0;
    const inCalc = calculateCashInBreakdown(inParsed, $("cashInChannel").value);
    $("cashInBreakdown").innerHTML = `
      <div class="summary-row"><dt>Channel</dt><dd>${inCalc.channelLabel}</dd></div>
      <div class="summary-row"><dt>Top-Up Amount</dt><dd class="tabular-nums">${fmtMoney(inCalc.amountCentavos)}</dd></div>
      <div class="summary-row"><dt>Channel Fee</dt><dd class="tabular-nums">${fmtMoney(inCalc.feeCentavos)}</dd></div>
      <div class="summary-row summary-total"><dt>Net Credited to Wallet</dt><dd class="tabular-nums">${fmtMoney(inCalc.netCreditedCentavos)}</dd></div>
    `;

    const outParsed = parseMajorToCentavos($("cashOutAmount").value || "0", uiState.currency) || 0;
    const outCalc = calculateCashOutBreakdown(outParsed, $("cashOutChannel").value);
    $("cashOutBreakdown").innerHTML = `
      <div class="summary-row"><dt>Withdrawal Amount</dt><dd class="tabular-nums">${fmtMoney(outCalc.amountCentavos)}</dd></div>
      <div class="summary-row"><dt>Processing Fee</dt><dd class="tabular-nums">${fmtMoney(outCalc.feeCentavos)}</dd></div>
      <div class="summary-row"><dt>Settlement Status</dt><dd>${outCalc.etaText}</dd></div>
      <div class="summary-row summary-total"><dt>Total Wallet Deduction</dt><dd class="tabular-nums">${fmtMoney(outCalc.totalDeductedCentavos)}</dd></div>
    `;
  }

  function renderCashTab(user) {
    const limits = getTierLimits(user.kycStatus);
    const dailyUsed = ledger.getDailyOutgoingUsedCentavos(user.uid);
    $("cashOutAvailableHint").textContent = `Available: ${fmtMoney(user.balanceCentavos)}`;
    $("cashOutLimitHint").textContent = `Daily left: ${fmtMoney(Math.max(0, limits.dailyOutCapCentavos - dailyUsed))}`;
    updateCashBreakdowns();
  }

  function renderReceiveTab(user) {
    $("receiveName").textContent = user.fullName;
    $("receiveWalletId").textContent = user.walletId;
    $("receiveHandle").textContent = user.handle;

    const rawReq = $("requestAmountInput").value.trim();
    const parsedCentavos = rawReq ? parseMajorToCentavos(rawReq, uiState.currency) : null;
    const amountParam = parsedCentavos && parsedCentavos > 0 ? `&amt=${parsedCentavos}` : "";
    const link = `${window.location.origin}${window.location.pathname}?payTo=${encodeURIComponent(user.walletId)}${amountParam}`;
    $("paymentLinkOutput").value = link;
    $("qrCodeContainer").innerHTML = buildPaymentQrSvg(link);
  }

  function renderHistoryTab(user) {
    const search = ($("filterSearch").value || "").trim().toLowerCase();
    const typeFilter = $("filterType").value;
    const statusFilter = $("filterStatus").value;

    const rows = ledger.getUserTransactions(user.uid).filter((tx) => {
      if (typeFilter !== "ALL" && tx.type !== typeFilter) return false;
      if (statusFilter !== "ALL" && tx.status !== statusFilter) return false;
      if (search) {
        const hay = `${tx.id} ${tx.counterpartyName} ${tx.note || ""} ${tx.type}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    const container = $("ledgerContainer");
    container.innerHTML = "";
    if (rows.length === 0) {
      container.innerHTML = `<div class="empty-state">No matching transactions found for the current filters.</div>`;
      return;
    }
    rows.forEach((tx) => container.appendChild(renderTxRow(tx)));
  }

  function openReceiptModal(txId) {
    const user = ledger.getActiveUser();
    if (!user) return;
    const tx = ledger.getUserTransactions(user.uid).find((t) => t.id === txId);
    if (!tx) return;

    uiState.activeReceiptTxId = tx.id;
    const pill = $("receiptStatusPill");
    pill.textContent = tx.status;
    pill.className = `pill ${
      tx.status === "COMPLETED" ? "pill-emerald" : tx.status === "PENDING" ? "pill-amber" : "pill-rose"
    }`;

    const sign = tx.direction === "IN" ? "+" : "-";
    $("receiptBody").innerHTML = `
      <dl class="summary-list">
        <div class="summary-row"><dt>Reference ID</dt><dd><code>${tx.id}</code></dd></div>
        <div class="summary-row"><dt>Transaction Type</dt><dd>${tx.type.replace("_", " ")}</dd></div>
        <div class="summary-row"><dt>Counterparty / Channel</dt><dd>${sanitizeText(tx.counterpartyName)}</dd></div>
        <div class="summary-row"><dt>Created Timestamp</dt><dd>${formatTimestamp(tx.timestamp)}</dd></div>
        <div class="summary-row"><dt>Principal Amount</dt><dd class="tabular-nums">${fmtMoney(tx.amountCentavos)}</dd></div>
        <div class="summary-row"><dt>Fee</dt><dd class="tabular-nums">${fmtMoney(tx.feeCentavos)}</dd></div>
        <div class="summary-row summary-total"><dt>Net Ledger Impact</dt><dd class="tabular-nums">${sign}${fmtMoney(Math.abs(tx.netEffectCentavos))}</dd></div>
        <div class="summary-row"><dt>Wallet Balance After</dt><dd class="tabular-nums">${fmtMoney(tx.balanceAfterCentavos)}</dd></div>
        ${tx.note ? `<div class="summary-row"><dt>Memo</dt><dd>${sanitizeText(tx.note)}</dd></div>` : ""}
      </dl>
    `;

    $("settlePendingBtn").classList.toggle("hidden", tx.status !== "PENDING");
    $("receiptModal").classList.remove("hidden");
  }

  function renderProfileTab(user) {
    const isVerified = user.kycStatus === "VERIFIED";
    $("profileKycPill").textContent = isVerified ? "Verified" : "Unverified";
    $("profileKycPill").className = `pill ${isVerified ? "pill-emerald" : "pill-amber"}`;

    if (document.activeElement !== $("profileDisplayName")) $("profileDisplayName").value = user.fullName;
    if (document.activeElement !== $("profileHandle")) $("profileHandle").value = user.handle;
    if (document.activeElement !== $("profileAvatarColor")) {
      $("profileAvatarColor").value = user.avatarClass || "avatar-emerald";
    }

    const limits = getTierLimits(user.kycStatus);
    $("limitsSummaryList").innerHTML = `
      <div class="summary-row"><dt>Current Tier</dt><dd>${limits.label}</dd></div>
      <div class="summary-row"><dt>Max Single Transaction</dt><dd class="tabular-nums">${fmtMoney(limits.perTxCapCentavos)}</dd></div>
      <div class="summary-row"><dt>Daily Outgoing Limit</dt><dd class="tabular-nums">${fmtMoney(limits.dailyOutCapCentavos)}</dd></div>
    `;
    $("kycUpgradeBox").classList.toggle("hidden", isVerified);
  }

  function renderShell() {
    const user = ledger.getActiveUser();
    syncCurrencyLabels();

    if (!user) {
      $("authView").classList.remove("hidden");
      $("walletShell").classList.add("hidden");
      $("headerAuthControls").classList.add("hidden");
      return;
    }

    $("authView").classList.add("hidden");
    $("walletShell").classList.remove("hidden");
    $("headerAuthControls").classList.remove("hidden");
    $("headerAvatar").textContent = getInitials(user.fullName);
    $("headerAvatar").className = `avatar-badge ${user.avatarClass || "avatar-emerald"}`;
    $("headerUserName").textContent = user.fullName;
    $("headerWalletId").textContent = user.walletId;
    $("demoResetBtn").classList.toggle("hidden", user.uid !== "usr_maria_demo");

    renderDashboard(user);
    renderSendTab(user);
    renderCashTab(user);
    renderReceiveTab(user);
    renderHistoryTab(user);
    renderProfileTab(user);
  }

  function openPinModal({ title, subtitle, onAuthorized }) {
    uiState.pendingPinAction = onAuthorized;
    $("pinModalTitle").textContent = title || "Authorize Transaction";
    $("pinModalSubtitle").textContent = subtitle || "Enter your 4–6 digit transaction PIN to execute this operation.";
    $("pinInput").value = "";
    $("pinModalAlert").classList.add("hidden");
    $("pinModal").classList.remove("hidden");
    window.setTimeout(() => $("pinInput").focus(), 40);
  }

  function closePinModal() {
    $("pinModal").classList.add("hidden");
    uiState.pendingPinAction = null;
  }

  function bindEvents() {
    $("tabLogin").addEventListener("click", () => switchAuthTab("login"));
    $("tabRegister").addEventListener("click", () => switchAuthTab("register"));

    $("loginForm").addEventListener("submit", (e) => {
      e.preventDefault();
      setAuthAlert("");
      try {
        ledger.login({ identifier: $("loginIdentifier").value, password: $("loginPassword").value });
        $("loginForm").reset();
        showToast("Signed in to PesoVault.");
        renderShell();
      } catch (err) {
        setAuthAlert(err.message);
      }
    });

    $("registerForm").addEventListener("submit", (e) => {
      e.preventDefault();
      setAuthAlert("");
      try {
        ledger.register({
          fullName: $("regFullName").value,
          email: $("regEmail").value,
          handle: $("regHandle").value,
          password: $("regPassword").value,
          pin: $("regPin").value,
        });
        $("registerForm").reset();
        showToast("Account created with ₱15,000.00 starter balance.");
        renderShell();
      } catch (err) {
        setAuthAlert(err.message);
      }
    });

    $("launchDemoBtn").addEventListener("click", () => {
      ledger.loginDemo();
      showToast("Demo wallet launched (Maria Santos).");
      renderShell();
    });

    $("demoResetBtn").addEventListener("click", () => {
      ledger.resetDemo();
      ledger.loginDemo();
      showToast("Demo sandbox reset to initial balances.");
      renderShell();
    });

    $("logoutBtn").addEventListener("click", () => {
      ledger.logout();
      renderShell();
    });

    $("currencyToggleBtn").addEventListener("click", () => {
      uiState.currency = uiState.currency === "PHP" ? "USD" : "PHP";
      renderShell();
    });

    $("toggleBalanceVisibilityBtn").addEventListener("click", () => {
      uiState.balanceHidden = !uiState.balanceHidden;
      const user = ledger.getActiveUser();
      if (user) renderDashboard(user);
    });

    $("copyWalletIdBtn").addEventListener("click", async () => {
      const user = ledger.getActiveUser();
      if (!user) return;
      try {
        await navigator.clipboard.writeText(user.walletId);
        showToast(`Copied Wallet ID ${user.walletId}`);
      } catch {
        showToast(`Wallet ID: ${user.walletId}`);
      }
    });

    document.querySelectorAll(".nav-pill").forEach((btn) => {
      btn.addEventListener("click", () => switchNav(btn.dataset.nav));
    });

    document.querySelectorAll("[data-quick-nav]").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchNav(btn.dataset.quickNav);
        if (btn.dataset.cashMode) switchCashMode(btn.dataset.cashMode);
      });
    });

    $("lookupRecipientBtn").addEventListener("click", () => handleRecipientLookup());
    $("sendForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const user = ledger.getActiveUser();
      if (!user) return;
      $("sendAlert").classList.add("hidden");
      $("sendAmountError").classList.add("hidden");

      const recipient = handleRecipientLookup();
      if (!recipient) {
        $("sendAlert").textContent = "Please select or look up a valid recipient before reviewing.";
        $("sendAlert").classList.remove("hidden");
        return;
      }

      const check = validateOutgoingAmount({
        rawAmount: $("sendAmount").value,
        currencyCode: uiState.currency,
        availableBalanceCentavos: user.balanceCentavos,
        dailyOutgoingUsedCentavos: ledger.getDailyOutgoingUsedCentavos(user.uid),
        kycStatus: user.kycStatus,
        extraFeeCentavos: 0,
      });

      if (!check.ok) {
        $("sendAmountError").textContent = check.message;
        $("sendAmountError").classList.remove("hidden");
        return;
      }

      uiState.reviewedTransfer = {
        recipientQuery: recipient.walletId,
        recipientName: `${recipient.fullName} (${recipient.handle})`,
        recipientWalletId: recipient.walletId,
        amountCentavos: check.amountCentavos,
        note: $("sendNote").value,
      };

      $("sendReviewSummary").innerHTML = `
        <div class="summary-row"><dt>Recipient</dt><dd>${sanitizeText(uiState.reviewedTransfer.recipientName)}</dd></div>
        <div class="summary-row"><dt>Wallet ID</dt><dd><code>${uiState.reviewedTransfer.recipientWalletId}</code></dd></div>
        <div class="summary-row"><dt>Transfer Amount</dt><dd class="tabular-nums">${fmtMoney(check.amountCentavos)}</dd></div>
        <div class="summary-row"><dt>Transfer Fee</dt><dd class="tabular-nums">${fmtMoney(0)}</dd></div>
        <div class="summary-row summary-total"><dt>Total Debit</dt><dd class="tabular-nums">${fmtMoney(check.amountCentavos)}</dd></div>
      `;
      $("sendForm").classList.add("hidden");
      $("sendReviewPanel").classList.remove("hidden");
    });

    $("sendBackBtn").addEventListener("click", () => {
      $("sendReviewPanel").classList.add("hidden");
      $("sendForm").classList.remove("hidden");
    });

    $("sendAuthorizeBtn").addEventListener("click", () => {
      const user = ledger.getActiveUser();
      const draft = uiState.reviewedTransfer;
      if (!user || !draft) return;
      openPinModal({
        title: "Authorize P2P Transfer",
        subtitle: `Send ${fmtMoney(draft.amountCentavos)} to ${draft.recipientName}.`,
        onAuthorized: () => {
          const tx = ledger.executeP2PTransfer({
            senderUid: user.uid,
            recipientQuery: draft.recipientQuery,
            amountCentavos: draft.amountCentavos,
            note: draft.note,
          });
          uiState.reviewedTransfer = null;
          $("sendForm").reset();
          $("recipientPreviewCard").classList.add("hidden");
          $("sendReviewPanel").classList.add("hidden");
          $("sendForm").classList.remove("hidden");
          renderShell();
          openReceiptModal(tx.id);
          showToast(`Sent ${fmtMoney(tx.amountCentavos)} to ${draft.recipientName}.`);
        },
      });
    });

    $("modeCashInBtn").addEventListener("click", () => switchCashMode("cash_in"));
    $("modeCashOutBtn").addEventListener("click", () => switchCashMode("cash_out"));
    $("cashInChannel").addEventListener("change", updateCashBreakdowns);
    $("cashInAmount").addEventListener("input", updateCashBreakdowns);
    $("cashOutChannel").addEventListener("change", updateCashBreakdowns);
    $("cashOutAmount").addEventListener("input", updateCashBreakdowns);

    $("cashInForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const user = ledger.getActiveUser();
      if (!user) return;
      $("cashInAmountError").classList.add("hidden");
      $("cashAlert").classList.add("hidden");

      const check = validateCashInAmount({ rawAmount: $("cashInAmount").value, currencyCode: uiState.currency });
      if (!check.ok) {
        $("cashInAmountError").textContent = check.message;
        $("cashInAmountError").classList.remove("hidden");
        return;
      }

      try {
        const tx = ledger.executeCashIn({
          uid: user.uid,
          channel: $("cashInChannel").value,
          accountRef: $("cashInAccountRef").value,
          amountCentavos: check.amountCentavos,
        });
        $("cashInAmount").value = "";
        renderShell();
        openReceiptModal(tx.id);
        showToast(`Topped up ${fmtMoney(tx.amountCentavos)}.`);
      } catch (err) {
        $("cashAlert").textContent = err.message;
        $("cashAlert").classList.remove("hidden");
      }
    });

    $("cashOutForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const user = ledger.getActiveUser();
      if (!user) return;
      $("cashOutAmountError").classList.add("hidden");
      $("cashAlert").classList.add("hidden");

      const channel = $("cashOutChannel").value;
      const preParsed = parseMajorToCentavos($("cashOutAmount").value, uiState.currency) || 0;
      const previewCalc = calculateCashOutBreakdown(preParsed, channel);

      const check = validateOutgoingAmount({
        rawAmount: $("cashOutAmount").value,
        currencyCode: uiState.currency,
        availableBalanceCentavos: user.balanceCentavos,
        dailyOutgoingUsedCentavos: ledger.getDailyOutgoingUsedCentavos(user.uid),
        kycStatus: user.kycStatus,
        extraFeeCentavos: previewCalc.feeCentavos,
      });

      if (!check.ok) {
        $("cashOutAmountError").textContent = check.message;
        $("cashOutAmountError").classList.remove("hidden");
        return;
      }

      const calc = calculateCashOutBreakdown(check.amountCentavos, channel);
      uiState.reviewedCashOut = {
        channel,
        destination: $("cashOutDestination").value,
        amountCentavos: calc.amountCentavos,
        feeCentavos: calc.feeCentavos,
        totalDeductedCentavos: calc.totalDeductedCentavos,
        etaText: calc.etaText,
      };

      $("cashOutReviewSummary").innerHTML = `
        <div class="summary-row"><dt>Channel</dt><dd>${calc.channelLabel}</dd></div>
        <div class="summary-row"><dt>Destination</dt><dd>${sanitizeText(uiState.reviewedCashOut.destination)}</dd></div>
        <div class="summary-row"><dt>Withdrawal Amount</dt><dd class="tabular-nums">${fmtMoney(calc.amountCentavos)}</dd></div>
        <div class="summary-row"><dt>Fee</dt><dd class="tabular-nums">${fmtMoney(calc.feeCentavos)}</dd></div>
        <div class="summary-row"><dt>Settlement Status</dt><dd>${calc.etaText}</dd></div>
        <div class="summary-row summary-total"><dt>Total Wallet Deduction</dt><dd class="tabular-nums">${fmtMoney(calc.totalDeductedCentavos)}</dd></div>
      `;
      $("cashOutForm").classList.add("hidden");
      $("cashOutReviewPanel").classList.remove("hidden");
    });

    $("cashOutBackBtn").addEventListener("click", () => {
      $("cashOutReviewPanel").classList.add("hidden");
      $("cashOutForm").classList.remove("hidden");
    });

    $("cashOutAuthorizeBtn").addEventListener("click", () => {
      const user = ledger.getActiveUser();
      const draft = uiState.reviewedCashOut;
      if (!user || !draft) return;
      openPinModal({
        title: "Authorize Cash Out",
        subtitle: `Withdraw ${fmtMoney(draft.amountCentavos)} (${fmtMoney(draft.totalDeductedCentavos)} total debit).`,
        onAuthorized: () => {
          const tx = ledger.executeCashOut({
            uid: user.uid,
            channel: draft.channel,
            destination: draft.destination,
            amountCentavos: draft.amountCentavos,
          });
          uiState.reviewedCashOut = null;
          $("cashOutAmount").value = "";
          $("cashOutReviewPanel").classList.add("hidden");
          $("cashOutForm").classList.remove("hidden");
          renderShell();
          openReceiptModal(tx.id);
          showToast(`Cash-out ${tx.status.toLowerCase()}: ${tx.id}`);
        },
      });
    });

    $("requestAmountInput").addEventListener("input", () => {
      const user = ledger.getActiveUser();
      if (user) renderReceiveTab(user);
    });

    $("copyPaymentLinkBtn").addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText($("paymentLinkOutput").value);
        showToast("Payment link copied to clipboard.");
      } catch {
        showToast("Payment link ready to copy.");
      }
    });

    $("filterSearch").addEventListener("input", () => {
      const user = ledger.getActiveUser();
      if (user) renderHistoryTab(user);
    });
    $("filterType").addEventListener("change", () => {
      const user = ledger.getActiveUser();
      if (user) renderHistoryTab(user);
    });
    $("filterStatus").addEventListener("change", () => {
      const user = ledger.getActiveUser();
      if (user) renderHistoryTab(user);
    });

    $("exportCsvBtn").addEventListener("click", () => {
      const user = ledger.getActiveUser();
      if (!user) return;
      const rows = ledger.getUserTransactions(user.uid);
      const header = ["Reference ID", "Type", "Status", "Counterparty", "Amount (PHP)", "Fee (PHP)", "Timestamp"];
      const lines = [
        header.join(","),
        ...rows.map((r) =>
          [
            r.id,
            r.type,
            r.status,
            `"${String(r.counterpartyName).replace(/"/g, '""')}"`,
            (r.amountCentavos / 100).toFixed(2),
            (r.feeCentavos / 100).toFixed(2),
            new Date(r.timestamp).toISOString(),
          ].join(",")
        ),
      ];
      const blob = new Blob([lines.join("\n")], { type: "text/csv;charset=utf-8;" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${user.walletId}-ledger.csv`;
      a.click();
      URL.revokeObjectURL(url);
      showToast("Exported ledger CSV.");
    });

    $("profileForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const user = ledger.getActiveUser();
      if (!user) return;
      try {
        ledger.updateProfile(user.uid, {
          fullName: $("profileDisplayName").value,
          handle: $("profileHandle").value,
          avatarClass: $("profileAvatarColor").value,
          newPin: $("profileNewPin").value,
        });
        $("profileNewPin").value = "";
        $("profileAlert").textContent = "Profile settings saved.";
        $("profileAlert").classList.remove("hidden");
        renderShell();
        showToast("Profile updated.");
      } catch (err) {
        showToast(err.message);
      }
    });

    $("verifyAccountBtn").addEventListener("click", () => {
      const user = ledger.getActiveUser();
      if (!user) return;
      ledger.upgradeKycTier(user.uid);
      renderShell();
      showToast("Account upgraded to Verified Tier (₱100k daily limit).");
    });

    $("closePinModalBtn").addEventListener("click", closePinModal);
    $("cancelPinBtn").addEventListener("click", closePinModal);
    $("pinModalForm").addEventListener("submit", (e) => {
      e.preventDefault();
      const user = ledger.getActiveUser();
      if (!user || !uiState.pendingPinAction) return;

      const now = Date.now();
      if (uiState.pinLockedUntil > now) {
        const secs = Math.ceil((uiState.pinLockedUntil - now) / 1000);
        $("pinModalAlert").textContent = `Too many attempts. Try again in ${secs}s.`;
        $("pinModalAlert").classList.remove("hidden");
        return;
      }

      if (!ledger.verifyPin(user.uid, $("pinInput").value.trim())) {
        uiState.pinAttempts += 1;
        if (uiState.pinAttempts >= 5) {
          uiState.pinLockedUntil = Date.now() + 30_000;
          uiState.pinAttempts = 0;
          $("pinModalAlert").textContent = "PIN locked for 30 seconds after 5 failed attempts.";
        } else {
          $("pinModalAlert").textContent = `Incorrect PIN (${uiState.pinAttempts}/5 attempts used).`;
        }
        $("pinModalAlert").classList.remove("hidden");
        return;
      }

      uiState.pinAttempts = 0;
      const action = uiState.pendingPinAction;
      closePinModal();
      try {
        action();
      } catch (err) {
        showToast(err.message);
      }
    });

    $("closeReceiptModalBtn").addEventListener("click", () => $("receiptModal").classList.add("hidden"));
    $("doneReceiptBtn").addEventListener("click", () => $("receiptModal").classList.add("hidden"));
    $("printReceiptBtn").addEventListener("click", () => window.print());
    $("settlePendingBtn").addEventListener("click", () => {
      const user = ledger.getActiveUser();
      if (!user || !uiState.activeReceiptTxId) return;
      try {
        ledger.settlePendingTransaction(user.uid, uiState.activeReceiptTxId);
        renderShell();
        openReceiptModal(uiState.activeReceiptTxId);
        showToast("Pending transaction cleared as COMPLETED.");
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  bindEvents();
  renderShell();
})();
