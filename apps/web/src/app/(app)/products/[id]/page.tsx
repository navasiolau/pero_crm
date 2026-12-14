import {canAddProductWork} from "@/server/works/access";
import {listWorkPriceOptions,listProductWorkOperations} from "@/server/works/queries";
import { fieldProductStatuses, lateProductDetailStatuses } from "@/lib/field-product-visibility";
import { notFound, redirect } from "next/navigation";
import { TriangleAlert } from "lucide-react";

import { auth } from "@/auth";
import { Badge } from "@/components/ui/badge";
import { displayClientName } from "@/lib/labels";
import { prisma } from "@/lib/prisma";
import { ADMIN_ROLES, FIELD_ROLES, MANAGER_ROLES, OFFICE_ROLES, WAREHOUSE_MANAGE_ROLES, WAREHOUSE_MONEY_ROLES, hasAnyRole } from "@/lib/roles";
import {canViewProductMoney} from "@/lib/product-financial-access";
import { canEditProductTechnicalBlock, operationalProductWhere, resolveVisibilityActor } from "@/server/access/visibility";
import { canManageProductFiles } from "@/lib/file-management";
import { allocatedWorkQuantity } from "@/lib/work-shares";
import { getProductFor } from "@/server/products/queries";
import { deleteProductSketchAction } from "@/server/products/cover-actions";
import { listClients, listEngineers, listWorkers } from "@/server/projects/queries";
import {listWorkerAllocationData} from "@/server/tasks/worker-allocation-queries";
import { mapTaskDetails } from "@/server/tasks/queries";
import { getProductCardMaterials, listProductMaterialOptions } from "@/server/warehouse/queries";

import { ProductMeasurement, ProductDocuments } from "@/components/product-attachments";
import {ordinaryFileListView} from "@/server/files/list-view";
import { productAttachmentGroups } from "@/lib/product-attachment-groups";
import { MaterialsTab } from "../../projects/[id]/materials-tab";
import { TasksTab } from "../../projects/[id]/tasks-tab";
import { ProductHeader } from "./product-header";
import { ProductInlineProvider } from "@/components/product-inline-provider";
import { ProductInlineTitle, ProductInlineContacts, ProductInlineDetails } from "@/components/product-inline-fields";
import { ProductCoverClient } from "./product-sketch";
import { SinglePercentageRow } from "./product-percentage-panel";
import { getProductPercentageView } from "@/server/product-percentage-pay/queries";
import { ProductFinance } from "./product-finance";
import { getProductCosts } from "@/server/finance/product-costs";
import { ProductSinglePage } from "./product-overview";
import { EntityJournal } from "@/components/journal/entity-journal";

import { resolveProductReturn } from "@/lib/product-return-navigation";

export const dynamic = "force-dynamic";

export default async function ProductPage({
  params, searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const session = await auth();
  if (!session?.user) redirect("/login");
  const actor = await resolveVisibilityActor(prisma, session.user);
  const { id } = await params;
  const role = session.user.roles;

  const product = await getProductFor(session.user.id, role, id);
  if (!product) notFound();
  const returnDestination = resolveProductReturn((await searchParams).returnTo, product.project.id);

  const canManage = hasAnyRole(role, MANAGER_ROLES);
  const canViewAllPercentage = canViewProductMoney(role);
  const canEditTech = canEditProductTechnicalBlock(actor, product) && (canManage || product.engineerId === actor.id);
  const canManageFiles = canManageProductFiles(role, product) && (canManage ||
    !!await prisma.product.findFirst({ where: { id: product.id, AND: [operationalProductWhere(actor)] }, select: { id: true } }));
  const canAllocateWork=hasAnyRole(role,FIELD_ROLES)&&fieldProductStatuses(role).includes(product.status)&&!canManage;
  const allocationData=canAllocateWork?await listWorkerAllocationData(session.user.id,product.id):undefined;
  const canAddWork=canAddProductWork(role,product.status,product);
  const workOperations=await listProductWorkOperations(actor,product.id);
  const showAmount = canViewProductMoney(role);
  const showMaterials = hasAnyRole(role, OFFICE_ROLES) || lateProductDetailStatuses(role).includes(product.status);
  const showMoney = hasAnyRole(role, WAREHOUSE_MONEY_ROLES);
  const canIssueReturn=hasAnyRole(role,WAREHOUSE_MANAGE_ROLES);
  const showJournal = hasAnyRole(role, ADMIN_ROLES);


  const [clients, workers, engineers, priceItems, materialsData, materialOptions, percentageView, finances] =
    await Promise.all([
      canManage ? listClients(actor) : Promise.resolve([]),
      listWorkers(),
      listEngineers(),
      listWorkPriceOptions(actor,product.id),
      showMaterials ? getProductCardMaterials(product.id, actor) : Promise.resolve(null),
      showMaterials && (canManage||canIssueReturn) ? listProductMaterialOptions(session.user) : Promise.resolve({plan:[],issue:[]}),
      getProductPercentageView({ id: session.user.id, roles: role }, product.id),
      hasAnyRole(role, ADMIN_ROLES) ? getProductCosts(session.user, product.id, prisma) : null,
    ]);

  const fileRows = await ordinaryFileListView(prisma, actor, product.files);
  const attachments = productAttachmentGroups(fileRows, product.sketchFile?.id);

  const percentagePeople = workers.map(user => ({ id: user.id, name: user.name, active: true, roles: user.roles }));
  const percentageProps = { productId: product.id, canManage, canViewAll: canViewAllPercentage };
  return (
    <ProductInlineProvider key={product.id} productId={product.id} technicalSpecifications={product.technicalSpecifications} initial={{
      title: product.title, kind: product.kind, quantity: product.quantity, expectedPrice: showAmount ? product.expectedPrice?.toString() ?? null : null, engineerId: product.engineerId, description: product.description, "project.clientId": product.project.client.id,
    }}>
      <ProductSinglePage
        finance={finances ? <ProductFinance data={finances} /> : null}
        journal={showJournal ? <EntityJournal scope={{ kind: "product", id: product.id }} whenVisible/> : null}
        overview={<ProductCoverClient
          productId={product.id} projectId={product.project.id}
          cover={product.sketchFile ? { id: product.sketchFile.id, fileName: product.sketchFile.fileName, mimeType: product.sketchFile.mimeType, hasThumb: product.sketchFile.hasThumb } : null}
          actorRoles={role} canManageFiles={canManageFiles}
          canDeleteCover={canManageFiles}
          deleteCoverAction={deleteProductSketchAction}
          header={<div className="flex min-w-0 flex-col gap-4" data-product-header="stacked">
            <ProductHeader product={{id:product.id,number:product.number,title:product.title,kind:product.kind,status:product.status,expectedPrice:showAmount?product.expectedPrice?.toString()??null:null,quantity:product.quantity,description:product.description,projectId:product.project.id,projectStage:product.project.stage,canAccessDraft:product.canAccessDraft,engineerId:product.engineerId}}
              currency={product.project.currency} canManage={canManage} showAmount={showAmount} actorRoles={role} actorUserId={session.user.id} backHref={returnDestination.href} hasB3d={percentageView.hasB3d} noModel={percentageView.noModel} />
            <ProductInlineTitle number={product.number} canManage={canManage}/>
            <ProductInlineContacts canManage={canManage} clients={(canManage?clients:[product.project.client]).map(client=>({id:client.id,label:displayClientName(client),phone:client.phone,address:client.address}))}/>
          </div>}
          details={<ProductInlineDetails canManage={canManage} canEditTech={canEditTech}
            showAmount={showAmount} currency={product.project.currency}
            notice={showMaterials&&materialsData?.hasShortage?<Badge variant="destructive"><TriangleAlert/>Нехватка материалов</Badge>:null}
            measurement={<ProductMeasurement projectId={product.project.id} productId={product.id} files={attachments.measurement} canEdit={canManageFiles} />}
            engineer={<SinglePercentageRow {...percentageProps} kind="ENGINEERING" section={percentageView.sections.ENGINEERING} assignedEngineerId={product.engineerId} editEngineer candidates={engineers.map(user => ({ id: user.id, name: user.name, active: true, roles: user.roles }))} />}
          />}
        />}
        documents={<ProductDocuments projectId={product.project.id} productId={product.id} production={attachments.production} installation={attachments.installation} canEdit={canManageFiles} canManage={canManage} noModel={percentageView.noModel} />}
        assembly={<SinglePercentageRow {...percentageProps} kind="ASSEMBLY" section={percentageView.sections.ASSEMBLY} candidates={percentagePeople.filter(user => user.roles.includes("WORKER"))} />}
        installation={<SinglePercentageRow {...percentageProps} kind="INSTALLATION" section={percentageView.sections.INSTALLATION} candidates={percentagePeople.filter(user => user.roles.includes("MOUNTER"))} />}
        works={<TasksTab
            projectId={product.project.id}
            productId={product.id}
            productQuantity={product.quantity}
            productStatus={product.status}
            products={[
              { id: product.id, number: product.number, title: product.title },
            ]}
            tasks={await mapTaskDetails(product.tasks, actor, product)}
            works={product.works.map((work) => ({
              id: work.id,
              title: work.title,
              productId: work.productId,
              canDistributePiecework: work.canDistributePiecework && workOperations[work.id] !== undefined,
              quantity: work.quantity.toString(),
              quantityPerUnit: work.quantityPerUnit?.toString() ?? null,
              unitSnapshot:work.unitSnapshot,
              allocated: workOperations[work.id]?.allocated ?? allocatedWorkQuantity(work.tasks),
              operation:workOperations[work.id],
              priceSnapshot: work.priceSnapshot?.toString() ?? null,
              total: work.total?.toString() ?? null,
              paymentKind: work.paymentKind,
              stagePayPoolId:work.stagePayPoolId,
              canAllocateWorker:allocationData?.eligibleWorkIds.includes(work.id)??false,
              linkedTask: work.tasks[0]
                ? { id: work.tasks[0].id, title: work.tasks[0].title, status: work.tasks[0].status }
                : null,
            }))}
            canAddWork={canAddWork && (canManage || priceItems.length > 0)}
            canAllocateWork={canAllocateWork}
            actorUserId={session.user.id}
            allocationData={allocationData}
            priceItems={priceItems.map((item) => ({
              id: item.id,
              name: item.name,
              unit: item.unit,
              price: item.price.toString(),
            }))}
            canManage={canManage}
            showWorkMoney={showAmount}
            workers={workers.map((worker) => ({
              id: worker.id,
              name: worker.name,
              hint: worker.position ?? undefined,
            }))}
          />}
        materials={showMaterials && materialsData ? (<MaterialsTab
              productId={product.id}
            productQuantity={product.quantity}
              lines={materialsData.lines}
              movements={materialsData.movements}
              materialsTotalByn={materialsData.materialsTotalByn}
              options={materialOptions.plan}
              issueOptions={materialOptions.issue}
              returnSources={materialsData.returnSources}
              warehouseReady={materialsData.warehouseReady}
              canManage={canManage}
              canIssueReturn={canIssueReturn}
              showMoney={showMoney}
            />) : null}
      />
    </ProductInlineProvider>
  );
}
