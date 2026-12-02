import { effectivePercentageAmount, percentageAmountInclude } from "./effective-amount";
import { calculateWholeProductPercentage } from "@/lib/product-percentage-ceil";
import {canViewProductMoney} from "@/lib/product-financial-access";
import { Prisma, type PrismaClient, type Role } from "@prisma/client";
import { MAX_PRODUCT_PERCENTAGE_RATE } from "@/lib/product-percentage-rate-limit";
import { singleProductPercentagePreview } from "@/lib/single-product-percentage-ui";
import type { ProductPercentageView, ProductPercentageSectionView } from "@/lib/product-percentage-view";
import { PERCENTAGE_STAGE_POLICY } from "./stage-policy";
import { hasAnyRole, MANAGER_ROLES } from "@/lib/roles";
import { prisma } from "@/lib/prisma";
import { fileVisibilityWhere, productVisibilityWhere, resolveVisibilityActor } from "@/server/access/visibility";
import { readOwnPercentageAccruals } from "@/server/payroll/product-accruals";

type Reader = Pick<PrismaClient, "product" | "task" | "productPercentageParticipant" | "user" | "payrollEntry">;
export async function getProductPercentageView(actor: { id: string; roles: Role[] }, productId: string,
  database: Reader = prisma): Promise<ProductPercentageView> {
  const visibilityActor = await resolveVisibilityActor(database, actor);
  const product = await database.product.findFirst({ where: { AND: [{ id: productId }, productVisibilityWhere(visibilityActor)] },
    include: { project: { select: { currency: true } }, engineer: { select: { id:true, name: true, active:true, roles:true } }, mounter: { select: { id:true,name:true,active:true,roles:true } },assembler: { select: {id:true,name:true,active:true,roles:true} },
      percentageConfigs: { include: { participants: { include: { user: { select: { name: true } } } } } },
      percentageCompletions: { include: { shares: { include: percentageAmountInclude } } },
      stagePayPools: { where: { kind: "ENGINEERING" }, include: { settlement: true } },
      files: { where: { AND:[fileVisibilityWhere(visibilityActor),{ fileName: { endsWith: ".b3d", mode: "insensitive" } }] }, select: { id: true }, take: 1 },
    } });
  if (!product) throw new Error("Изделие не найдено");
  const manager = hasAnyRole(actor.roles, MANAGER_ROLES);
  const financeView = canViewProductMoney(actor.roles);
  const [engineers, assemblers, mounters, ownAccruals] = await Promise.all([
    manager ? database.user.findMany({ where: { active: true, roles: { hasSome: ["ENGINEER"] } }, select: { id: true, name: true } }) : [],
    manager ? database.user.findMany({ where: { active: true, roles: { hasSome: ["WORKER"] } }, select: { id: true, name: true } }) : [],
    manager ? database.user.findMany({ where: { active: true, roles: { hasSome: ["MOUNTER"] } }, select: { id: true, name: true } }) : [],
    financeView ? null : readOwnPercentageAccruals(database, actor.id, product),
  ]);
  const sections = Object.fromEntries((["ENGINEERING","ASSEMBLY", "INSTALLATION"] as const).map((kind) => {
    const policy=PERCENTAGE_STAGE_POLICY[kind];
    const config = product.percentageConfigs.find((row) => row.kind === kind);
    const completion = product.percentageCompletions.find((row) => row.kind === kind);
    const editableAfterSkip = completion?.state === "SKIPPED_ONCE";
    const displayCompletion = editableAfterSkip ? null : completion;
    const latestAdjustment=completion?.shares.flatMap(row=>row.adjustments??[]).sort((a,b)=>b.configRevision-a.configRevision).at(0);
    const pool = kind === "ENGINEERING" ? product.stagePayPools.at(0) : null;
    const assigneeUser = product[policy.recipient];
    const assignee = assigneeUser ? {userId:product[policy.assignment]!,name:assigneeUser.name,active:assigneeUser.active,eligible:assigneeUser.roles?.includes(policy.role) ?? false} : null;
    const quantity=Number.isSafeInteger(product.quantity)&&product.quantity>0?product.quantity:null;
    const productTotal=product.expectedPrice!==null&&quantity!==null?new Prisma.Decimal(product.expectedPrice.toString()).mul(quantity).toFixed(2):null;
    const currentAssigneeForecast=!!assignee&&(!!displayCompletion||pool?.state==="SETTLED"||pool?.state==="LEGACY_PROTECTED")&&!completion?.shares.some(row=>row.userId===assignee.userId);
    let draftTotal:string|null=null;
    // Прогноз суммы виден ДО назначения и при пропущенном начислении (ставка задана позже): нужны только ставка и цена.
    // Начисление при этом НЕ выполняется — оно происходит только сменой статуса.
    if((!completion||editableAfterSkip)&&product.project.currency==="BYN"&&pool?.state!=="SETTLED"&&pool?.state!=="LEGACY_PROTECTED"&&config?.ratePercent!==null&&config?.ratePercent!==undefined){
      const rate=new Prisma.Decimal(config.ratePercent.toString());
      if(rate.isZero())draftTotal="0.00";
      else if(rate.lte(MAX_PRODUCT_PERCENTAGE_RATE)&&productTotal!==null&&product.expectedPrice!==null){try{draftTotal=calculateWholeProductPercentage({kind,unitPrice:product.expectedPrice!.toString(),quantity,rate:rate.toString()})?.amount??null;}catch{draftTotal=null;}}

    }
    const legacyPaidSummary = financeView && pool?.settlement
      ? { amount: pool.settlement.amount.toString(), currency: pool.settlement.payrollCurrency, count: 1 } : null;
    // Назначенный специалист виден своей строкой всегда — даже при пустых долях (пропущенное
    // начисление): сумма ему показывается, в зарплату запишется только сменой статуса.
    // Доля без суммы добирает прогноз, если строка принадлежит текущему назначенному.
    const members = completion && completion.shares.length ? completion.shares.map(row=>({userId:row.userId,name:row.userNameSnapshot,shareUnits:row.shareUnits,amount:effectivePercentageAmount(row)??(row.userId===assignee?.userId?draftTotal:null)}))
      : assignee ? [{userId:assignee.userId,name:assignee.name,shareUnits:1000000,amount:draftTotal}] : [];
    // Текущий назначенный без доли виден своей строкой прогноза (но не пустой строкой).
    if (assignee && draftTotal !== null && !members.some((row) => row.userId === assignee.userId)) members.push({userId:assignee.userId,name:assignee.name,shareUnits:1000000,amount:draftTotal});
    // Текущий выбранный сотрудник может отличаться от исторического получателя.
    if(assignee&&!members.some(row=>row.userId===assignee.userId)&&product.project.currency==="BYN"){
      const forecast=calculateWholeProductPercentage({kind,unitPrice:product.expectedPrice?.toString()??null,quantity,rate:config?.ratePercent?.toString()??null})?.amount??null;
      members.push({userId:assignee.userId,name:assignee.name,shareUnits:1000000,amount:forecast});
    }
    if(currentAssigneeForecast&&product.project.currency==="BYN"){
      const member=members.find(row=>row.userId===assignee!.userId);
      if(member)member.amount=calculateWholeProductPercentage({kind,unitPrice:product.expectedPrice?.toString()??null,quantity,rate:config?.ratePercent?.toString()??null})?.amount??null;
    }
    const actualAccrual = ownAccruals?.get(kind) ?? null;
    const ownMember = financeView
      ? members.find(row => row.userId === actor.id && assignee?.userId === actor.id) ?? null
      : actualAccrual?.amount != null ? actualAccrual : null;
    const canSeeInstallationPreview = !financeView && kind === "INSTALLATION" &&
      product.status !== "DONE" && product.project.currency === "BYN" && actualAccrual === null &&
      assignee?.userId === actor.id && assignee.active && assignee.eligible && actor.roles.includes("MOUNTER");
    const ownInstallationPreview = canSeeInstallationPreview
      ? singleProductPercentagePreview({
        state: "DRAFT",
        kind,
        version: 4,
        unitPrice: product.expectedPrice?.toString() ?? null,
        quantity,
        rate: config?.ratePercent?.toString() ?? null,
        frozenTotal: null,
      })
      : null;
    const amounts = displayCompletion?.shares.map(row => effectivePercentageAmount(row)) ?? [];
    const effectiveTotal = amounts.length && amounts.every(value => value !== null)
      ? amounts.reduce<Prisma.Decimal>((sum, value) => sum.plus(value!), new Prisma.Decimal(0)).toString()
      : null;
    const view: ProductPercentageSectionView = {
      hasConfiguration: Boolean(config),
      currentRatePercent: financeView ? config?.ratePercent?.toString()??null : null,
      assignee,
      unitPrice: financeView ? currentAssigneeForecast?product.expectedPrice?.toString()??null:latestAdjustment?.unitPrice.toString()??(completion ? completion.priceSnapshot?.toString()??null : product.expectedPrice?.toString()??null) : null,
      quantity: currentAssigneeForecast?quantity:latestAdjustment?.quantity??(completion ? completion.quantitySnapshot??null : quantity),
      productTotal: financeView ? currentAssigneeForecast?productTotal:latestAdjustment?latestAdjustment.unitPrice.mul(latestAdjustment.quantity).toFixed(2):completion ? completion.totalSnapshot?.toString()??null : productTotal : null,
      calculationVersion: currentAssigneeForecast||latestAdjustment?4:completion?.calculationVersion===4 ? 4 : completion?.calculationVersion===3 ? 3 : completion?.calculationVersion===2 ? 2 : completion ? 1 : 4,
      recipientCandidates: manager ? (kind==="ENGINEERING"?engineers:kind==="ASSEMBLY"?assemblers:mounters).map(user=>({userId:user.id,name:user.name})) : [],
      kind, state: completion?.state ?? (pool?.state === "SETTLED" || pool?.state === "LEGACY_PROTECTED" ? "LEGACY_PROTECTED" : "DRAFT"),
      ratePercent: financeView ? currentAssigneeForecast?config?.ratePercent?.toString()??null:latestAdjustment?.ratePercent.toString()??(displayCompletion ? displayCompletion.ratePercentSnapshot?.toString()??null : config?.ratePercent?.toString()??null) : null,
      price: financeView ? currentAssigneeForecast?product.expectedPrice?.toString()??null:latestAdjustment?.unitPrice.toString()??(displayCompletion ? displayCompletion.priceSnapshot?.toString()??null : product.expectedPrice?.toString()??null) : null,
      productCurrency: displayCompletion?.productCurrency ?? product.project.currency,
      payrollCurrency: displayCompletion?.payrollCurrency ?? null,
      total: financeView ? (currentAssigneeForecast?members.find(row=>row.userId===assignee!.userId)?.amount??null:effectiveTotal??latestAdjustment?.amount.toString()??displayCompletion?.amount?.toString() ?? draftTotal) : ownMember?.amount ?? null,
      members: financeView ? members : [], revision: config?.revision ?? 0,
      canManage: manager&&product.status!=="DONE",
      canTransfer: false,
      ownMember, ownInstallationPreview, legacyPaidSummary,
      skippedSnapshot: editableAfterSkip && financeView ? { completedAt: completion.completedAt.toISOString(), reason: completion.reason,
        price: completion.priceSnapshot?.toString() ?? null, ratePercent: completion.ratePercentSnapshot?.toString() ?? null,
        productCurrency: completion.productCurrency,
        members: completion.shares.map((row) => ({ userId: row.userId, name: row.userNameSnapshot, shareUnits: row.shareUnits })) } : null,
      transferCandidates: [],
    };
    return [kind, view];
  })) as ProductPercentageView["sections"];
  return { productId, noModel: product.noModel, hasB3d: product.files.length > 0, sections };
}
