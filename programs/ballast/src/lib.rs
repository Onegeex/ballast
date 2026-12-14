//! Ballast: guardrailed tokenized-stock basket rebalancer.
//!
//! An off-chain agent proposes rebalances. This program enforces the owner's
//! risk limits. A proposal that breaks a limit is still written on-chain, with
//! status Rejected and a reason code, so every attempt leaves a public record.
//! Only the owner can execute an approved proposal, and the agent can never
//! withdraw funds.
//!
//! Devnet note: tokenized stocks do not exist on devnet. The program trades
//! mock SPL mints (mint authority = the `mint_auth` PDA) against a mock venue
//! that settles at the agent-attested CoinGecko mainnet price, minus the
//! proposal's recorded slippage.

use anchor_lang::prelude::*;
use anchor_spl::token::{self, Burn, Mint, MintTo, Token, TokenAccount, Transfer};

declare_id!("8EUeNnyfn9x96bmBNpyVeHxNWpTAESiXDgZu6devtHfx");

pub const MAX_ASSETS: usize = 8;
pub const BPS: u64 = 10_000;
pub const PRICE_SCALE: u128 = 1_000_000; // prices are USD * 1e6
pub const PROPOSAL_TTL_SECS: i64 = 600;
pub const FAUCET_COOLDOWN_SECS: i64 = 600;
pub const FAUCET_MAX_PER_MINT: u64 = 50_000_000_000; // 50,000 units at 6 decimals

// Rejection codes, recorded on-chain in Proposal.reject_code.
pub const R_STALE: u8 = 1;
pub const R_NOT_ALLOWED: u8 = 2;
pub const R_TRADE_TOO_BIG: u8 = 3;
pub const R_SLIPPAGE: u8 = 4;
pub const R_TURNOVER_CAP: u8 = 5;
pub const R_NO_DRIFT: u8 = 6;
pub const R_PREMIUM: u8 = 7;
pub const R_PAUSED: u8 = 8;
pub const R_INVALID: u8 = 9;

pub const ST_PENDING: u8 = 0;
pub const ST_REJECTED: u8 = 1;
pub const ST_EXECUTED: u8 = 2;
pub const ST_EXPIRED: u8 = 3;

pub const SIDE_SELL: u8 = 0;
pub const SIDE_BUY: u8 = 1;

#[program]
pub mod ballast {
    use super::*;

    /// Owner creates a basket with target weights, limits and the agent key.
    pub fn init_basket(
        ctx: Context<InitBasket>,
        targets: Vec<Target>,
        limits: Limits,
        agent: Pubkey,
    ) -> Result<()> {
        validate_targets(&targets, &ctx.accounts.usdc_mint.key())?;
        validate_limits(&limits)?;
        let b = &mut ctx.accounts.basket;
        b.owner = ctx.accounts.owner.key();
        b.agent = agent;
        b.usdc_mint = ctx.accounts.usdc_mint.key();
        b.paused = false;
        b.bump = ctx.bumps.basket;
        b.targets = targets;
        b.limits = limits;
        b.turnover_today_bps = 0;
        b.day_index = day_index(Clock::get()?.unix_timestamp);
        b.proposal_count = 0;
        b.executed_count = 0;
        b.rejected_count = 0;
        emit!(BasketCreated { basket: b.key(), owner: b.owner, agent });
        Ok(())
    }

    /// Owner creates the basket-owned vault for one mint (a target or USDC).
    pub fn init_vault(ctx: Context<InitVault>) -> Result<()> {
        let b = &ctx.accounts.basket;
        let m = ctx.accounts.mint.key();
        require!(
            m == b.usdc_mint || b.targets.iter().any(|t| t.mint == m),
            BallastError::MintNotInBasket
        );
        Ok(())
    }

    pub fn update_limits(ctx: Context<OwnerOnly>, limits: Limits) -> Result<()> {
        validate_limits(&limits)?;
        ctx.accounts.basket.limits = limits;
        emit!(LimitsUpdated { basket: ctx.accounts.basket.key(), limits });
        Ok(())
    }

    pub fn update_targets(ctx: Context<OwnerOnly>, targets: Vec<Target>) -> Result<()> {
        let usdc = ctx.accounts.basket.usdc_mint;
        validate_targets(&targets, &usdc)?;
        ctx.accounts.basket.targets = targets;
        Ok(())
    }

    /// Kill switch. While paused, every proposal is rejected and nothing executes.
    pub fn set_paused(ctx: Context<OwnerOnly>, paused: bool) -> Result<()> {
        ctx.accounts.basket.paused = paused;
        emit!(PauseChanged { basket: ctx.accounts.basket.key(), paused });
        Ok(())
    }

    pub fn set_agent(ctx: Context<OwnerOnly>, agent: Pubkey) -> Result<()> {
        ctx.accounts.basket.agent = agent;
        Ok(())
    }

    pub fn deposit(ctx: Context<Deposit>, amount: u64) -> Result<()> {
        require!(amount > 0, BallastError::ZeroAmount);
        token::transfer(
            CpiContext::new(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.owner_ata.to_account_info(),
                    to: ctx.accounts.vault.to_account_info(),
                    authority: ctx.accounts.owner.to_account_info(),
                },
            ),
            amount,
        )
    }

    /// Owner only. The agent has no path to this instruction.
    pub fn withdraw(ctx: Context<Withdraw>, amount: u64) -> Result<()> {
        require!(amount > 0, BallastError::ZeroAmount);
        let owner = ctx.accounts.basket.owner;
        let seeds: &[&[u8]] = &[b"basket", owner.as_ref(), &[ctx.accounts.basket.bump]];
        token::transfer(
            CpiContext::new_with_signer(
                ctx.accounts.token_program.to_account_info(),
                Transfer {
                    from: ctx.accounts.vault.to_account_info(),
                    to: ctx.accounts.owner_ata.to_account_info(),
                    authority: ctx.accounts.basket.to_account_info(),
                },
                &[seeds],
            ),
            amount,
        )
    }

    /// Agent proposes a rebalance. This instruction succeeds whenever the
    /// accounts are well formed: a limit breach is recorded as Rejected{code}
    /// rather than failing the transaction, so rejections stay on-chain.
    ///
    /// remaining_accounts: the basket vault for each target, in target order,
    /// then the USDC vault.
    pub fn propose_rebalance<'info>(
        ctx: Context<'_, '_, 'info, 'info, ProposeRebalance<'info>>,
        id: u64,
        snapshot_hash: [u8; 32],
        snapshot_ts: i64,
        quotes: Vec<Quote>,
        legs: Vec<Leg>,
    ) -> Result<()> {
        let basket_key = ctx.accounts.basket.key();
        let now = Clock::get()?.unix_timestamp;
        let b = &mut ctx.accounts.basket;
        require!(id == b.proposal_count, BallastError::BadProposalId);
        require!(legs.len() <= MAX_ASSETS && quotes.len() <= MAX_ASSETS, BallastError::TooMany);

        // Read current balances from the basket vaults (fail closed on any mismatch).
        let n = b.targets.len();
        require!(ctx.remaining_accounts.len() == n + 1, BallastError::BadVaults);
        let mut balances: Vec<u64> = Vec::with_capacity(n);
        for (i, t) in b.targets.iter().enumerate() {
            balances.push(read_vault(&ctx.remaining_accounts[i], &basket_key, &t.mint, ctx.program_id)?);
        }
        let usdc_bal = read_vault(&ctx.remaining_accounts[n], &basket_key, &b.usdc_mint, ctx.program_id)?;

        roll_day(b, now);
        let eval = evaluate(b, now, snapshot_ts, &quotes, &legs, &balances, usdc_bal);

        let p = &mut ctx.accounts.proposal;
        p.basket = basket_key;
        p.id = id;
        p.snapshot_hash = snapshot_hash;
        p.snapshot_ts = snapshot_ts;
        p.created_at = now;
        p.quotes = quotes;
        p.legs = legs;
        p.nav_usd_e6 = eval.nav_e6;
        p.turnover_bps = eval.turnover_bps;
        p.max_drift_bps = eval.max_drift_bps;
        p.bump = ctx.bumps.proposal;
        b.proposal_count = b.proposal_count.checked_add(1).ok_or(BallastError::MathOverflow)?;

        match eval.reject {
            Some(code) => {
                p.status = ST_REJECTED;
                p.reject_code = code;
                b.rejected_count = b.rejected_count.saturating_add(1);
                emit!(ProposalRejected { basket: basket_key, id, code });
            }
            None => {
                p.status = ST_PENDING;
                p.reject_code = 0;
                emit!(ProposalCreated {
                    basket: basket_key,
                    id,
                    legs: p.legs.len() as u8,
                    turnover_bps: eval.turnover_bps,
                    nav_usd_e6: eval.nav_e6,
                });
            }
        }
        Ok(())
    }

    /// Owner approves and executes a pending proposal in one signature.
    /// Sells settle first, then buys, against the mock venue at the attested
    /// price with the recorded slippage applied against the basket.
    ///
    /// remaining_accounts: for each leg, in order: [leg mint (mut), basket vault for that mint (mut)].
    pub fn execute_rebalance<'info>(
        ctx: Context<'_, '_, 'info, 'info, ExecuteRebalance<'info>>,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let basket_key = ctx.accounts.basket.key();
        {
            let b = &mut ctx.accounts.basket;
            let p = &ctx.accounts.proposal;
            require!(p.status == ST_PENDING, BallastError::NotPending);
            require!(!b.paused, BallastError::Paused);
            require!(
                now.checked_sub(p.snapshot_ts).ok_or(BallastError::MathOverflow)?
                    <= b.limits.max_snapshot_age_secs as i64,
                BallastError::Stale
            );
            roll_day(b, now);
            let new_turnover = (b.turnover_today_bps as u32)
                .checked_add(p.turnover_bps as u32)
                .ok_or(BallastError::MathOverflow)?;
            require!(
                new_turnover <= b.limits.daily_turnover_cap_bps as u32,
                BallastError::TurnoverCap
            );
            b.turnover_today_bps = new_turnover as u16;
        }

        let legs = ctx.accounts.proposal.legs.clone();
        require!(ctx.remaining_accounts.len() == legs.len() * 2, BallastError::BadVaults);

        let owner = ctx.accounts.basket.owner;
        let basket_bump = ctx.accounts.basket.bump;
        let basket_seeds: &[&[u8]] = &[b"basket", owner.as_ref(), &[basket_bump]];
        let auth_bump = ctx.bumps.mint_auth;
        let auth_seeds: &[&[u8]] = &[b"mint_auth", &[auth_bump]];

        let mut usdc_in: u64 = 0;
        let mut usdc_out: u64 = 0;
        // Two passes: sells first so their proceeds fund the buys.
        for pass in [SIDE_SELL, SIDE_BUY] {
            for (i, leg) in legs.iter().enumerate() {
                if leg.side != pass {
                    continue;
                }
                let mint_ai = &ctx.remaining_accounts[2 * i];
                let vault_ai = &ctx.remaining_accounts[2 * i + 1];
                require_keys_eq!(mint_ai.key(), leg.mint, BallastError::BadVaults);
                let (expected_vault, _) = Pubkey::find_program_address(
                    &[b"vault", basket_key.as_ref(), leg.mint.as_ref()],
                    ctx.program_id,
                );
                require_keys_eq!(vault_ai.key(), expected_vault, BallastError::BadVaults);

                let notional = notional_e6(leg.amount, leg.price_usd_e6)?;
                if leg.side == SIDE_SELL {
                    let proceeds = apply_bps_down(notional, leg.est_slippage_bps)?;
                    token::burn(
                        CpiContext::new_with_signer(
                            ctx.accounts.token_program.to_account_info(),
                            Burn { mint: mint_ai.clone(), from: vault_ai.clone(), authority: ctx.accounts.basket.to_account_info() },
                            &[basket_seeds],
                        ),
                        leg.amount,
                    )?;
                    token::mint_to(
                        CpiContext::new_with_signer(
                            ctx.accounts.token_program.to_account_info(),
                            MintTo {
                                mint: ctx.accounts.usdc_mint.to_account_info(),
                                to: ctx.accounts.usdc_vault.to_account_info(),
                                authority: ctx.accounts.mint_auth.to_account_info(),
                            },
                            &[auth_seeds],
                        ),
                        proceeds,
                    )?;
                    usdc_in = usdc_in.checked_add(proceeds).ok_or(BallastError::MathOverflow)?;
                } else {
                    let cost = apply_bps_up(notional, leg.est_slippage_bps)?;
                    token::burn(
                        CpiContext::new_with_signer(
                            ctx.accounts.token_program.to_account_info(),
                            Burn {
                                mint: ctx.accounts.usdc_mint.to_account_info(),
                                from: ctx.accounts.usdc_vault.to_account_info(),
                                authority: ctx.accounts.basket.to_account_info(),
                            },
                            &[basket_seeds],
                        ),
                        cost,
                    )?;
                    token::mint_to(
                        CpiContext::new_with_signer(
                            ctx.accounts.token_program.to_account_info(),
                            MintTo { mint: mint_ai.clone(), to: vault_ai.clone(), authority: ctx.accounts.mint_auth.to_account_info() },
                            &[auth_seeds],
                        ),
                        leg.amount,
                    )?;
                    usdc_out = usdc_out.checked_add(cost).ok_or(BallastError::MathOverflow)?;
                }
            }
        }

        let b = &mut ctx.accounts.basket;
        b.executed_count = b.executed_count.saturating_add(1);
        let p = &mut ctx.accounts.proposal;
        p.status = ST_EXECUTED;
        p.executed_at = now;
        emit!(RebalanceExecuted {
            basket: basket_key,
            id: p.id,
            legs: legs.len() as u8,
            usdc_in,
            usdc_out,
            turnover_bps: p.turnover_bps,
        });
        Ok(())
    }

    /// Anyone can expire a pending proposal after the TTL.
    pub fn expire_proposal(ctx: Context<ExpireProposal>) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let p = &mut ctx.accounts.proposal;
        require!(p.status == ST_PENDING, BallastError::NotPending);
        require!(now - p.created_at > PROPOSAL_TTL_SECS, BallastError::NotExpired);
        p.status = ST_EXPIRED;
        Ok(())
    }

    /// Owner dismisses a pending proposal.
    pub fn dismiss_proposal(ctx: Context<DismissProposal>) -> Result<()> {
        let p = &mut ctx.accounts.proposal;
        require!(p.status == ST_PENDING, BallastError::NotPending);
        p.status = ST_EXPIRED;
        Ok(())
    }

    /// Devnet faucet for the mock mints, rate limited per wallet.
    /// remaining_accounts: pairs of [mock mint (mut), user's token account for it (mut)].
    pub fn faucet<'info>(
        ctx: Context<'_, '_, 'info, 'info, Faucet<'info>>,
        amounts: Vec<u64>,
    ) -> Result<()> {
        let now = Clock::get()?.unix_timestamp;
        let claim = &mut ctx.accounts.claim;
        require!(
            claim.last_claim == 0 || now - claim.last_claim >= FAUCET_COOLDOWN_SECS,
            BallastError::FaucetCooldown
        );
        claim.last_claim = now;
        require!(ctx.remaining_accounts.len() == amounts.len() * 2, BallastError::BadVaults);
        require!(amounts.len() <= MAX_ASSETS + 1, BallastError::TooMany);
        let bump = ctx.bumps.mint_auth;
        let seeds: &[&[u8]] = &[b"mint_auth", &[bump]];
        for (i, amt) in amounts.iter().enumerate() {
            require!(*amt <= FAUCET_MAX_PER_MINT, BallastError::FaucetTooMuch);
            let mint_ai = &ctx.remaining_accounts[2 * i];
            let dest_ai = &ctx.remaining_accounts[2 * i + 1];
            let dest = TokenAccount::try_deserialize(&mut &dest_ai.try_borrow_data()?[..])?;
            require_keys_eq!(dest.owner, ctx.accounts.user.key(), BallastError::BadVaults);
            require_keys_eq!(dest.mint, mint_ai.key(), BallastError::BadVaults);
            token::mint_to(
                CpiContext::new_with_signer(
                    ctx.accounts.token_program.to_account_info(),
                    MintTo { mint: mint_ai.clone(), to: dest_ai.clone(), authority: ctx.accounts.mint_auth.to_account_info() },
                    &[seeds],
                ),
                *amt,
            )?;
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Pure checks (unit tested below)
// ---------------------------------------------------------------------------

pub struct Evaluation {
    pub reject: Option<u8>,
    pub nav_e6: u64,
    pub turnover_bps: u16,
    pub max_drift_bps: u16,
}

pub fn day_index(ts: i64) -> u32 {
    (ts.max(0) / 86_400) as u32
}

fn roll_day(b: &mut Basket, now: i64) {
    let d = day_index(now);
    if d != b.day_index {
        b.day_index = d;
        b.turnover_today_bps = 0;
    }
}

pub fn notional_e6(amount: u64, price_e6: u64) -> Result<u64> {
    let v = (amount as u128)
        .checked_mul(price_e6 as u128)
        .ok_or(BallastError::MathOverflow)?
        / PRICE_SCALE;
    u64::try_from(v).map_err(|_| BallastError::MathOverflow.into())
}

fn apply_bps_down(v: u64, bps: u16) -> Result<u64> {
    let r = (v as u128) * (BPS as u128 - (bps as u128).min(BPS as u128)) / BPS as u128;
    u64::try_from(r).map_err(|_| BallastError::MathOverflow.into())
}

fn apply_bps_up(v: u64, bps: u16) -> Result<u64> {
    let r = (v as u128) * (BPS as u128 + bps as u128) / BPS as u128;
    u64::try_from(r).map_err(|_| BallastError::MathOverflow.into())
}

/// Every check, in order. Returns the first failing rejection code.
/// Any arithmetic problem rejects (fail closed).
pub fn evaluate(
    b: &Basket,
    now: i64,
    snapshot_ts: i64,
    quotes: &[Quote],
    legs: &[Leg],
    balances: &[u64],
    usdc_bal: u64,
) -> Evaluation {
    let mut ev = Evaluation { reject: None, nav_e6: 0, turnover_bps: 0, max_drift_bps: 0 };
    let l = &b.limits;
    if b.paused {
        ev.reject = Some(R_PAUSED);
        return ev;
    }
    // E1 stale (also reject snapshots from the future beyond 60s of clock skew)
    let age = now.saturating_sub(snapshot_ts);
    if age > l.max_snapshot_age_secs as i64 || snapshot_ts > now + 60 {
        ev.reject = Some(R_STALE);
        return ev;
    }
    if legs.is_empty() || balances.len() != b.targets.len() {
        ev.reject = Some(R_INVALID);
        return ev;
    }
    // Every target needs exactly one quote with a positive price.
    let mut prices: Vec<u64> = Vec::with_capacity(b.targets.len());
    for t in b.targets.iter() {
        match quotes.iter().find(|q| q.mint == t.mint) {
            Some(q) if q.price_usd_e6 > 0 => prices.push(q.price_usd_e6),
            _ => {
                ev.reject = Some(R_INVALID);
                return ev;
            }
        }
    }
    // E2 every leg must trade a mint in the basket targets, at the quoted price.
    for leg in legs {
        match b.targets.iter().position(|t| t.mint == leg.mint) {
            None => {
                ev.reject = Some(R_NOT_ALLOWED);
                return ev;
            }
            Some(i) => {
                if leg.price_usd_e6 != prices[i] || leg.amount == 0 || leg.side > SIDE_BUY {
                    ev.reject = Some(R_INVALID);
                    return ev;
                }
            }
        }
    }
    // NAV and weights
    let mut values: Vec<u128> = Vec::with_capacity(prices.len());
    let mut nav: u128 = usdc_bal as u128;
    for (i, p) in prices.iter().enumerate() {
        let v = (balances[i] as u128).saturating_mul(*p as u128) / PRICE_SCALE;
        values.push(v);
        nav = nav.saturating_add(v);
    }
    if nav == 0 || nav > u64::MAX as u128 {
        ev.reject = Some(R_INVALID);
        return ev;
    }
    ev.nav_e6 = nav as u64;
    let mut max_drift: u128 = 0;
    for (i, t) in b.targets.iter().enumerate() {
        let w = values[i] * BPS as u128 / nav;
        let d = if w > t.weight_bps as u128 { w - t.weight_bps as u128 } else { t.weight_bps as u128 - w };
        max_drift = max_drift.max(d);
    }
    ev.max_drift_bps = max_drift.min(u16::MAX as u128) as u16;

    // E3 per-leg size, and total turnover for E5
    let mut turnover: u128 = 0;
    for leg in legs {
        let notional = (leg.amount as u128).saturating_mul(leg.price_usd_e6 as u128) / PRICE_SCALE;
        let leg_bps = notional * BPS as u128 / nav;
        turnover = turnover.saturating_add(leg_bps);
        if leg_bps > l.max_trade_bps_of_nav as u128 {
            ev.turnover_bps = turnover.min(u16::MAX as u128) as u16;
            ev.reject = Some(R_TRADE_TOO_BIG);
            return ev;
        }
    }
    ev.turnover_bps = turnover.min(u16::MAX as u128) as u16;
    // E4 slippage
    if legs.iter().any(|leg| leg.est_slippage_bps > l.max_slippage_bps) {
        ev.reject = Some(R_SLIPPAGE);
        return ev;
    }
    // E5 daily turnover cap
    if (b.turnover_today_bps as u128).saturating_add(turnover) > l.daily_turnover_cap_bps as u128 {
        ev.reject = Some(R_TURNOVER_CAP);
        return ev;
    }
    // E6 nothing to fix: stops churning
    if max_drift < l.drift_threshold_bps as u128 {
        ev.reject = Some(R_NO_DRIFT);
        return ev;
    }
    // E7 do not buy a token trading at a premium above the limit vs its peers
    for leg in legs.iter().filter(|x| x.side == SIDE_BUY) {
        let prem = quotes.iter().find(|q| q.mint == leg.mint).map(|q| q.premium_bps.unsigned_abs()).unwrap_or(0);
        if prem > l.max_premium_bps as u32 {
            ev.reject = Some(R_PREMIUM);
            return ev;
        }
    }
    ev
}

fn validate_targets(targets: &[Target], usdc: &Pubkey) -> Result<()> {
    require!(!targets.is_empty() && targets.len() <= MAX_ASSETS, BallastError::TooMany);
    let mut sum: u32 = 0;
    for (i, t) in targets.iter().enumerate() {
        require!(t.mint != *usdc, BallastError::BadTargets);
        require!(!targets[..i].iter().any(|o| o.mint == t.mint), BallastError::BadTargets);
        sum += t.weight_bps as u32;
    }
    // Weights cover the risky assets; any remainder (10000 - sum) is the USDC cash target.
    require!(sum <= BPS as u32, BallastError::BadTargets);
    Ok(())
}

fn validate_limits(l: &Limits) -> Result<()> {
    require!(
        l.max_trade_bps_of_nav <= 10_000
            && l.max_slippage_bps <= 2_000
            && l.drift_threshold_bps <= 10_000
            && l.daily_turnover_cap_bps <= 20_000
            && l.max_snapshot_age_secs > 0
            && l.max_snapshot_age_secs <= 86_400,
        BallastError::BadLimits
    );
    Ok(())
}

fn read_vault(ai: &AccountInfo, basket: &Pubkey, mint: &Pubkey, program_id: &Pubkey) -> Result<u64> {
    let (expected, _) = Pubkey::find_program_address(&[b"vault", basket.as_ref(), mint.as_ref()], program_id);
    require_keys_eq!(ai.key(), expected, BallastError::BadVaults);
    require_keys_eq!(*ai.owner, token::ID, BallastError::BadVaults);
    let ta = TokenAccount::try_deserialize(&mut &ai.try_borrow_data()?[..])?;
    require_keys_eq!(ta.mint, *mint, BallastError::BadVaults);
    Ok(ta.amount)
}

// ---------------------------------------------------------------------------
// Accounts and types
// ---------------------------------------------------------------------------

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, InitSpace)]
pub struct Target {
    pub mint: Pubkey,
    pub weight_bps: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, InitSpace)]
pub struct Limits {
    pub max_trade_bps_of_nav: u16,
    pub max_slippage_bps: u16,
    pub drift_threshold_bps: u16,
    pub max_snapshot_age_secs: u32,
    pub daily_turnover_cap_bps: u16,
    pub max_premium_bps: u16,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, InitSpace)]
pub struct Quote {
    pub mint: Pubkey,
    pub price_usd_e6: u64,
    /// Premium of this token vs other issuers' tokens for the same stock, in bps (signed).
    pub premium_bps: i32,
}

#[derive(AnchorSerialize, AnchorDeserialize, Clone, Copy, Debug, PartialEq, InitSpace)]
pub struct Leg {
    pub mint: Pubkey,
    pub side: u8,
    pub amount: u64,
    pub price_usd_e6: u64,
    pub est_slippage_bps: u16,
}

#[account]
#[derive(InitSpace)]
pub struct Basket {
    pub owner: Pubkey,
    pub agent: Pubkey,
    pub usdc_mint: Pubkey,
    pub paused: bool,
    pub bump: u8,
    #[max_len(8)]
    pub targets: Vec<Target>,
    pub limits: Limits,
    pub turnover_today_bps: u16,
    pub day_index: u32,
    pub proposal_count: u64,
    pub executed_count: u64,
    pub rejected_count: u64,
}

#[account]
#[derive(InitSpace)]
pub struct Proposal {
    pub basket: Pubkey,
    pub id: u64,
    pub snapshot_hash: [u8; 32],
    pub snapshot_ts: i64,
    pub created_at: i64,
    pub executed_at: i64,
    #[max_len(8)]
    pub quotes: Vec<Quote>,
    #[max_len(8)]
    pub legs: Vec<Leg>,
    pub status: u8,
    pub reject_code: u8,
    pub nav_usd_e6: u64,
    pub turnover_bps: u16,
    pub max_drift_bps: u16,
    pub bump: u8,
}

#[account]
#[derive(InitSpace)]
pub struct FaucetClaim {
    pub last_claim: i64,
}

#[derive(Accounts)]
pub struct InitBasket<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(init, payer = owner, space = 8 + Basket::INIT_SPACE, seeds = [b"basket", owner.key().as_ref()], bump)]
    pub basket: Account<'info, Basket>,
    pub usdc_mint: Account<'info, Mint>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct InitVault<'info> {
    #[account(mut)]
    pub owner: Signer<'info>,
    #[account(seeds = [b"basket", owner.key().as_ref()], bump = basket.bump, has_one = owner)]
    pub basket: Account<'info, Basket>,
    pub mint: Account<'info, Mint>,
    #[account(init, payer = owner, seeds = [b"vault", basket.key().as_ref(), mint.key().as_ref()], bump,
        token::mint = mint, token::authority = basket)]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct OwnerOnly<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [b"basket", owner.key().as_ref()], bump = basket.bump, has_one = owner)]
    pub basket: Account<'info, Basket>,
}

#[derive(Accounts)]
pub struct Deposit<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [b"basket", owner.key().as_ref()], bump = basket.bump, has_one = owner)]
    pub basket: Account<'info, Basket>,
    #[account(mut, token::authority = owner)]
    pub owner_ata: Account<'info, TokenAccount>,
    #[account(mut, seeds = [b"vault", basket.key().as_ref(), owner_ata.mint.as_ref()], bump)]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct Withdraw<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [b"basket", owner.key().as_ref()], bump = basket.bump, has_one = owner)]
    pub basket: Account<'info, Basket>,
    #[account(mut, token::authority = owner)]
    pub owner_ata: Account<'info, TokenAccount>,
    #[account(mut, seeds = [b"vault", basket.key().as_ref(), owner_ata.mint.as_ref()], bump)]
    pub vault: Account<'info, TokenAccount>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
#[instruction(id: u64)]
pub struct ProposeRebalance<'info> {
    #[account(mut)]
    pub agent: Signer<'info>,
    #[account(mut, has_one = agent @ BallastError::NotAgent)]
    pub basket: Account<'info, Basket>,
    #[account(init, payer = agent, space = 8 + Proposal::INIT_SPACE,
        seeds = [b"proposal", basket.key().as_ref(), &id.to_le_bytes()], bump)]
    pub proposal: Account<'info, Proposal>,
    pub system_program: Program<'info, System>,
}

#[derive(Accounts)]
pub struct ExecuteRebalance<'info> {
    pub owner: Signer<'info>,
    #[account(mut, seeds = [b"basket", owner.key().as_ref()], bump = basket.bump, has_one = owner)]
    pub basket: Account<'info, Basket>,
    #[account(mut, has_one = basket)]
    pub proposal: Account<'info, Proposal>,
    #[account(mut, address = basket.usdc_mint)]
    pub usdc_mint: Account<'info, Mint>,
    #[account(mut, seeds = [b"vault", basket.key().as_ref(), usdc_mint.key().as_ref()], bump)]
    pub usdc_vault: Account<'info, TokenAccount>,
    /// CHECK: PDA used only as the mock mints' mint authority.
    #[account(seeds = [b"mint_auth"], bump)]
    pub mint_auth: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
}

#[derive(Accounts)]
pub struct ExpireProposal<'info> {
    #[account(mut)]
    pub proposal: Account<'info, Proposal>,
}

#[derive(Accounts)]
pub struct DismissProposal<'info> {
    pub owner: Signer<'info>,
    #[account(seeds = [b"basket", owner.key().as_ref()], bump = basket.bump, has_one = owner)]
    pub basket: Account<'info, Basket>,
    #[account(mut, has_one = basket)]
    pub proposal: Account<'info, Proposal>,
}

#[derive(Accounts)]
pub struct Faucet<'info> {
    #[account(mut)]
    pub user: Signer<'info>,
    #[account(init_if_needed, payer = user, space = 8 + FaucetClaim::INIT_SPACE, seeds = [b"faucet", user.key().as_ref()], bump)]
    pub claim: Account<'info, FaucetClaim>,
    /// CHECK: PDA used only as the mock mints' mint authority.
    #[account(seeds = [b"mint_auth"], bump)]
    pub mint_auth: UncheckedAccount<'info>,
    pub token_program: Program<'info, Token>,
    pub system_program: Program<'info, System>,
}

// ---------------------------------------------------------------------------
// Events and errors
// ---------------------------------------------------------------------------

#[event]
pub struct BasketCreated { pub basket: Pubkey, pub owner: Pubkey, pub agent: Pubkey }
#[event]
pub struct LimitsUpdated { pub basket: Pubkey, pub limits: Limits }
#[event]
pub struct PauseChanged { pub basket: Pubkey, pub paused: bool }
#[event]
pub struct ProposalCreated { pub basket: Pubkey, pub id: u64, pub legs: u8, pub turnover_bps: u16, pub nav_usd_e6: u64 }
#[event]
pub struct ProposalRejected { pub basket: Pubkey, pub id: u64, pub code: u8 }
#[event]
pub struct RebalanceExecuted { pub basket: Pubkey, pub id: u64, pub legs: u8, pub usdc_in: u64, pub usdc_out: u64, pub turnover_bps: u16 }

#[error_code]
pub enum BallastError {
    #[msg("Math overflow")] MathOverflow,
    #[msg("Too many assets or legs")] TooMany,
    #[msg("Invalid targets")] BadTargets,
    #[msg("Invalid limits")] BadLimits,
    #[msg("Vault accounts do not match the basket")] BadVaults,
    #[msg("Mint is not in this basket")] MintNotInBasket,
    #[msg("Only the basket's agent can propose")] NotAgent,
    #[msg("Proposal id must equal the basket's proposal count")] BadProposalId,
    #[msg("Proposal is not pending")] NotPending,
    #[msg("Proposal has not expired yet")] NotExpired,
    #[msg("Basket is paused")] Paused,
    #[msg("Snapshot is too old to execute")] Stale,
    #[msg("Daily turnover cap reached")] TurnoverCap,
    #[msg("Amount must be positive")] ZeroAmount,
    #[msg("Faucet cooldown: try again in a few minutes")] FaucetCooldown,
    #[msg("Faucet amount too large")] FaucetTooMuch,
}

// ---------------------------------------------------------------------------
// Unit tests for the guardrail logic (cargo test)
// ---------------------------------------------------------------------------
#[cfg(test)]
mod tests {
    use super::*;

    fn pk(n: u8) -> Pubkey { Pubkey::new_from_array([n; 32]) }

    fn basket() -> Basket {
        Basket {
            owner: pk(1), agent: pk(2), usdc_mint: pk(9), paused: false, bump: 255,
            targets: vec![Target { mint: pk(10), weight_bps: 5000 }, Target { mint: pk(11), weight_bps: 5000 }],
            limits: Limits { max_trade_bps_of_nav: 2500, max_slippage_bps: 100, drift_threshold_bps: 300,
                max_snapshot_age_secs: 120, daily_turnover_cap_bps: 5000, max_premium_bps: 150 },
            turnover_today_bps: 0, day_index: 0, proposal_count: 0, executed_count: 0, rejected_count: 0,
        }
    }
    fn quotes() -> Vec<Quote> {
        vec![Quote { mint: pk(10), price_usd_e6: 100_000_000, premium_bps: 10 },
             Quote { mint: pk(11), price_usd_e6: 50_000_000, premium_bps: -20 }]
    }
    // Drifted: 70 units of A ($7,000) and 60 units of B ($3,000), NAV $10,000. A is 70%, target 50%.
    fn bals() -> Vec<u64> { vec![70_000_000, 60_000_000] }
    fn sell_a(units: u64) -> Leg { Leg { mint: pk(10), side: SIDE_SELL, amount: units, price_usd_e6: 100_000_000, est_slippage_bps: 20 } }
    fn buy_b(units: u64) -> Leg { Leg { mint: pk(11), side: SIDE_BUY, amount: units, price_usd_e6: 50_000_000, est_slippage_bps: 20 } }
    const NOW: i64 = 1_800_000_000;

    #[test]
    fn happy_path() {
        let e = evaluate(&basket(), NOW, NOW - 10, &quotes(), &[sell_a(20_000_000), buy_b(40_000_000)], &bals(), 0);
        assert_eq!(e.reject, None);
        assert_eq!(e.nav_e6, 10_000_000_000);
        assert_eq!(e.max_drift_bps, 2000);
        assert_eq!(e.turnover_bps, 4000);
    }
    #[test]
    fn e1_stale() {
        let e = evaluate(&basket(), NOW, NOW - 500, &quotes(), &[sell_a(1_000_000)], &bals(), 0);
        assert_eq!(e.reject, Some(R_STALE));
    }
    #[test]
    fn e2_not_allowed() {
        let mut l = sell_a(1_000_000); l.mint = pk(77);
        assert_eq!(evaluate(&basket(), NOW, NOW, &quotes(), &[l], &bals(), 0).reject, Some(R_NOT_ALLOWED));
    }
    #[test]
    fn e3_too_big() {
        // 50 units of A = $5,000 = 50% of NAV > 25% cap
        assert_eq!(evaluate(&basket(), NOW, NOW, &quotes(), &[sell_a(50_000_000)], &bals(), 0).reject, Some(R_TRADE_TOO_BIG));
    }
    #[test]
    fn e4_slippage() {
        let mut l = sell_a(10_000_000); l.est_slippage_bps = 500;
        assert_eq!(evaluate(&basket(), NOW, NOW, &quotes(), &[l], &bals(), 0).reject, Some(R_SLIPPAGE));
    }
    #[test]
    fn e5_turnover() {
        let mut b = basket(); b.turnover_today_bps = 4500;
        assert_eq!(evaluate(&b, NOW, NOW, &quotes(), &[sell_a(10_000_000)], &bals(), 0).reject, Some(R_TURNOVER_CAP));
    }
    #[test]
    fn e6_no_drift() {
        // 50 A ($5,000) and 100 B ($5,000): balanced
        let e = evaluate(&basket(), NOW, NOW, &quotes(), &[sell_a(1_000_000)], &[50_000_000, 100_000_000], 0);
        assert_eq!(e.reject, Some(R_NO_DRIFT));
    }
    #[test]
    fn e7_premium() {
        let mut q = quotes(); q[1].premium_bps = 400;
        assert_eq!(evaluate(&basket(), NOW, NOW, &q, &[sell_a(20_000_000), buy_b(40_000_000)], &bals(), 0).reject, Some(R_PREMIUM));
    }
    #[test]
    fn e8_paused() {
        let mut b = basket(); b.paused = true;
        assert_eq!(evaluate(&b, NOW, NOW, &quotes(), &[sell_a(1_000_000)], &bals(), 0).reject, Some(R_PAUSED));
    }
    #[test]
    fn e9_price_mismatch_fails_closed() {
        let mut l = sell_a(1_000_000); l.price_usd_e6 = 1;
        assert_eq!(evaluate(&basket(), NOW, NOW, &quotes(), &[l], &bals(), 0).reject, Some(R_INVALID));
    }
    #[test]
    fn e9_missing_quote_fails_closed() {
        let q = vec![quotes()[0]];
        assert_eq!(evaluate(&basket(), NOW, NOW, &q, &[sell_a(1_000_000)], &bals(), 0).reject, Some(R_INVALID));
    }
}
