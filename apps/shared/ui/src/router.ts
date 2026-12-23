import type { Router } from 'vue-router';
import { createRouter, createWebHistory } from 'vue-router';
import InvoiceForm from './pages/InvoiceForm.vue';
import Invoices from './pages/Invoices.vue';
import Lab from './pages/Lab.vue';
import Reference from './pages/Reference.vue';

export const createAppRouter = (): Router =>
  createRouter({
    history: createWebHistory(),
    scrollBehavior: (_to, _from, saved) => saved ?? { top: 0 },
    routes: [
      { path: '/', redirect: '/invoices' },
      { path: '/invoices', component: Invoices, meta: { title: 'Invoices' } },
      { path: '/invoices/new', component: InvoiceForm, meta: { title: 'New invoice' } },
      { path: '/reference', component: Reference, meta: { title: 'Reference data' } },
      { path: '/lab', component: Lab, meta: { title: 'Performance Lab' } },
      { path: '/:path(.*)*', redirect: '/invoices' },
    ],
  });
