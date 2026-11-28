# PROJECT_MEMORY_MASTER.md — الذاكرة الشاملة والدستور الهندسي للمشروع
**اسم المشروع:** محرك ذكاء القرارات الديناميكي المستقل (Universal Decision Intelligence Engine)  
**الحالة الحالية:** اكتمل بناء والتحقق من جميع المراحل المعمارية (Phases 1, 2, 3A, 3B, 4) — `5/5` ملفات اختبار و`15/15` اختباراً ناجحاً (`npm run typecheck && npx vitest run`).  
**الهدف من الملف:** حفظ السياق الكامل، القرارات المعمارية، المعادلات الرياضية، وخريطة الملفات بحيث يمكن استئناف العمل في أي جلسة جديدة دون فقدان أي تفصيل.

---

## 1. الرؤية الجوهرية وفلسفة النظام
النظام هو **"معماري رياضي" مستقل عن المجال (Domain-Agnostic Decision Engine)** يعمل لأي متجر إلكتروني أو مصنع أو نشاط تشغيلي وفق 4 مراحل مترابطة:
1. **التهيئة الذكية وبناء أنطولوجيا البزنس (Smart Onboarding & Business Ontology):** تحويل طبيعة العمل إلى رسم بياني رياضي مجرد يتكون من **الموارد (Resources)**، **الأنشطة/القرارات (Activities)**، و**قيود الربط (Coupling Constraints)** مع قوالب جاهزة حسب القطاع.
2. **التفكيك والدمج في المصفوفة الكبرى (Master Matrix Composer):** دمج قيود المالية والمخازن والتشغيل والشحن في **مصفوفة رياضية واحدة (`Sparse MILP Matrix`)** عبر محرك **HiGHS** بحيث لا يتعارض قرار قسم مع قسم آخر.
3. **الحل الحتمي والمراجعة المستقلة (Deterministic Solve & Post-Solve Audit):** استخراج القيم المثلى ومراجعتها بحارس حسابي مستقل (`src/auditor.ts`) بهامش خطأ $10^{-6}$.
4. **التعديل الحي، المحاكاة، والتكامل الخارجي (Live Mutation, What-If & Grounding):** تعديل البنية أو الأرقام لحظياً، محاكاة السيناريوهات البديلة، ومطابقة البيانات الخام القادمة من المتاجر وأنظمة ERP تلقائياً.

---

## 2. القرارات المعمارية والحزمة التقنية المعتمدة
* **المسار المعتمد:** نواة نمذجة رياضية مجردة بالكامل (`Generic Graph-to-MILP Engine`) مغلفة بواجهة برمجية مستقلة متعددة العملاء (`Standalone Multi-Tenant API`) مع اعتماد متجر **«نبراس» (Nibras)** كأول بيئة اختبار واقعية (`Tenant #1`).
* **الحزمة التقنية:** TypeScript / Node.js (ESM `"type": "module"`, `strict: true`)، مكتبة `@bubblyworld/highs-ts` (`^1.4.1`)، مكتبة `zod` للتحقق الصارم، و`vitest` للاختبارات.
* **ملاحظة بيئة التشغيل (Windows):** طرفية `powershell.exe` المدمجة تنهار برمز خروج `-1073740791`؛ يجب دائماً تشغيل الأوامر عبر **Command Prompt (`cmd.exe`)** في VS Code.

---

## 3. الضوابط الرياضية وحواجز الجودة الخمسة
1. **بديل أسعار الظل (`Shadow Prices`):** ممنوع طلب `Duals / Shadow Prices` مع مسائل `MILP`؛ يُستعاض عنها بكشف الاختناقات من القيم الأولية (`src/analyzer.ts`) ومحاكاة «ماذا لو» (`src/simulator.ts`).
2. **معالجة تضارب القيود عبر متغيرات المرونة (`Slack Variables`):** إضافة متغير مرونة غير سالب لأي قيد يملك `soft_penalty > 0` وطرحه من دالة الهدف ($\max \sum c_j x_{j,t} - \sum P_k \text{slack}_k$) لمنع انهيار المحرك (`Infeasible`).
3. **فك الأفق الزمني (`Time Unrolling` & `Time Lag`):**
   * الموارد التراكمية (`accumulating`): $R_{r, t} = R_{r, t-1} + \sum_{j} (\text{per\_unit}_{j, r} \cdot x_{j, t - \text{lag}})$
   * السعات اللحظية (`instantaneous_capacity`): $R_{r, t} = \sum_{j} (\text{per\_unit}_{j, r} \cdot x_{j, t - \text{lag}})$
4. **الحد الأدنى للدفعة (`min_batch_if_active`):** ربط النشاط بمتغير ثنائي $y_{j,t} \in \{0,1\}$ لتحقيق $x_{j,t} = 0$ أو $x_{j,t} \ge \text{MOQ}$.
5. **عزل الذكاء الاصطناعي (`LLM Guardrails`):** يُمنع نموذج اللغة تماماً من إجراء أي حسابات أو كتابة معادلات LP خام؛ يُحصر دوره في توليد JSON محكوم بـ `Zod` وشرح النتائج المقفلة بالأرقام الفعلية.

---

## 4. خريطة ملفات المشروع المكتملة (15 اختباراً ناجحاً)

### المرحلة الأولى — النواة الرياضية وحارس التحقق (`Phase 1`)
* `SPEC.md`: الدستور الهندسي للمشروع.
* `package.json` & `tsconfig.json`: إعدادات الحزمة وTypeScript ESM الصارم.
* `src/schema.ts`: مخططات `Zod` للرسم البياني (`OntologyGraphSchema`).
* `src/compiler.ts`: المترجم الرياضي إلى مصفوفة `MILP` عبر `@bubblyworld/highs-ts`.
* `src/auditor.ts`: حارس التحقق المستقل بالعمليات البدائية فقط (بدون استيراد `highs-ts`).
* `tests/golden.test.ts`: 5 اختبارات محسوبة يدوياً (جميعها ناجحة).

### المرحلة الثانية — التعديل الحي ومحاكاة «ماذا لو» (`Phase 2`)
* `src/mutator.ts`: دوال التعديل غير القابلة للتغيير (`Immutable`) واتحاد الأوامر `GraphMutation` وتنظيف المراجع عند الحذف.
* `src/analyzer.ts`: كاشف الاختناقات والقيود الضاغطة (`analyzeBottlenecks`).
* `src/simulator.ts`: محاكي السيناريوهات (`simulateWhatIf`) وحساب الفروقات المالية (`Diff`).
* `tests/phase2.test.ts`: 3 اختبارات للتعديل الحي والمحاكاة وسلامة المراجع (جميعها ناجحة).

### المرحلة الثالثة — التشغيل، الذكاء الاصطناعي، والـ API (`Phases 3A & 3B`)
* `src/adapter.ts`: محول لقطات التشغيل الحية (`applyStateSnapshot`).
* `src/queue.ts`: طابور الموافقة على القرارات وتجهيز حمولات `Webhook` (`DecisionQueueStore`).
* `src/backtest.ts`: محرك الاختبار الرجعي على البيانات التاريخية (`runBacktest`).
* `tests/nibras.benchmark.test.ts`: اختبار الأداء الحي والاختبار الرجعي لمتجر **«نبراس»** (اختباران ناجحان).
* `db/schema.sql`: جداول PostgreSQL / Supabase الخمسة (`tenants`, `ontology_graphs`, `state_snapshots`, `solver_runs`, `decision_queue`).
* `src/repository.ts`: واجهة المستودع `DecisionEngineRepository` والتنفيذ في الذاكرة `InMemoryDecisionRepository`.
* `src/ai-bridge.ts`: جسر الذكاء الاصطناعي المحكوم (`translateOnboardingToGraph`, `translateIntentToMutations`, `explainRunResults`).
* `src/server.ts`: خادم HTTP المستقل متعدد العملاء (`createDecisionEngineServer`).
* `tests/phase3b.test.ts`: اختبار حواجز الذكاء الاصطناعي ودورة حياة الـ HTTP API (اختباران ناجحان).

### المرحلة الرابعة — قوالب القطاعات وطبقة ربط الدلالات (`Phase 4`)
* `src/templates.ts`: قوالب القطاعات الجاهزة (`ecommerce_supermarket`, `manufacturing_fmcg`, `logistics_fleet`) وأسئلة التهيئة الموجهة.
* `src/grounding.ts`: طبقة ربط الدلالات ومطابقة حقول البيانات الخام (`groundRawPayloadToSnapshot`, `suggestGroundingProfile`).
* `tests/phase4.test.ts`: 3 اختبارات للقوالب والمطابقة الدلالية (جميعها ناجحة).

---

## 5. الخطوة القادمة (الانتقال للإنتاج والربط الفعلي — Phase 5)
1. **نقطة التشغيل وموصلات الإنتاج (`src/index.ts`):** إضافة `SupabaseDecisionRepository` لربط `db/schema.sql` الفعلي، ومزود LLM حقيقي (OpenRouter / Gemini) لـ `LLMProvider`.
2. **الربط الحي مع متجر «نبراس»:** إعداد Edge Function / Webhook يرسل بيانات المخزون والسيولة والطلبات من «نبراس» عبر `groundRawPayloadToSnapshot` إلى مسار `/api/tenants/:tenantId/solve` وعرض القرارات في لوحة الإدارة للموافقة والتنفيذ.